/**
 * @module @kb-labs/gateway-auth/idp-group-mappings-store
 *
 * External IdP group-to-role mapping definitions (`idp_group_mappings`, ADR-0063 §2.3).
 *
 * Invariants:
 * - Never targets `system:owner` (`403 KB_AUTH_PRIVILEGE_ESCALATION`, `S-399.13`).
 * - Disabling, deleting, or retargeting a mapping immediately advances `policyRevision`
 *   so live synchronized grants are invalidated without waiting for another login (`S-399.13`).
 */

import { randomUUID } from 'node:crypto';
import type {
  BaseDocument,
  DocumentFilter,
  IDocumentDatabase,
  IDocumentTransaction,
} from '@kb-labs/core-platform/adapters';
import type { PolicyRevisionsStore } from './policy-revisions-store.js';
import { GatewayAuthError } from './rbac-errors.js';
import {
  normalizeBindingProjectId,
  type RoleBindingScopeType,
} from './role-bindings-store.js';
import { BUILTIN_ROLE_IDS } from './roles-store.js';
import type { DocumentWriteTarget } from './tx-runner.js';

const COLLECTION = 'idp_group_mappings';

/** Default 24-hour maximum age for synchronized IdP group claims (ADR-0063 §2.3). */
export const DEFAULT_MAX_GROUP_CLAIM_AGE_MS = 24 * 60 * 60 * 1000;

export interface IdpGroupMappingRecord {
  mappingId: string;
  tenantId: string;
  providerNamespaceId: string;
  externalGroupId: string;
  scopeType: RoleBindingScopeType;
  projectId: string;
  roleId: string;
  requireFreshClaims: boolean;
  maxGroupClaimAgeMs: number;
  enabled: boolean;
  revision: number;
  updatedBy: string;
  updatedAt: number;
}

interface IdpGroupMappingDoc extends BaseDocument {
  mappingId: string;
  tenantId: string;
  providerNamespaceId: string;
  externalGroupId: string;
  scopeType: RoleBindingScopeType;
  projectId: string;
  roleId: string;
  requireFreshClaims: boolean;
  maxGroupClaimAgeMs: number;
  enabled: boolean;
  revision: number;
  updatedBy: string;
  recordedUpdatedAt: number;
}

export interface CreateIdpGroupMappingInput {
  readonly mappingId?: string;
  readonly tenantId: string;
  readonly providerNamespaceId: string;
  readonly externalGroupId: string;
  readonly scopeType: RoleBindingScopeType;
  readonly projectId?: string;
  readonly roleId: string;
  readonly requireFreshClaims?: boolean;
  readonly maxGroupClaimAgeMs?: number;
  readonly enabled?: boolean;
  readonly updatedBy: string;
}

export interface UpdateIdpGroupMappingInput {
  readonly providerNamespaceId?: string;
  readonly externalGroupId?: string;
  readonly scopeType?: RoleBindingScopeType;
  readonly projectId?: string;
  readonly roleId?: string;
  readonly requireFreshClaims?: boolean;
  readonly maxGroupClaimAgeMs?: number;
  readonly enabled?: boolean;
  readonly updatedBy: string;
}

export interface IdpMappingMutationOptions {
  readonly tx?: IDocumentTransaction;
  readonly bumpRevision?: boolean;
}

export interface IdpGroupMappingsStoreOptions {
  readonly policyRevisions?: PolicyRevisionsStore;
  readonly now?: () => number;
}

function assertValidTargetRole(roleId: string): void {
  if (!roleId || roleId.trim() === '') {
    throw new GatewayAuthError('KB_RUNTIME_INPUT_INVALID', 'Mapping roleId must be non-empty.', {
      details: { field: 'roleId' },
    });
  }
  if (roleId === BUILTIN_ROLE_IDS.SYSTEM_OWNER) {
    throw new GatewayAuthError(
      'KB_AUTH_PRIVILEGE_ESCALATION',
      'IdP group mappings may never target system:owner.',
    );
  }
}

function assertValidMaxAge(ageMs: number): void {
  if (!Number.isFinite(ageMs) || ageMs <= 0) {
    throw new GatewayAuthError(
      'KB_RUNTIME_INPUT_INVALID',
      'maxGroupClaimAgeMs must be a positive finite number.',
      { details: { field: 'maxGroupClaimAgeMs' } },
    );
  }
}

const docToMapping = (doc: IdpGroupMappingDoc): IdpGroupMappingRecord => ({
  mappingId: doc.mappingId,
  tenantId: doc.tenantId,
  providerNamespaceId: doc.providerNamespaceId,
  externalGroupId: doc.externalGroupId,
  scopeType: doc.scopeType,
  projectId: doc.projectId,
  roleId: doc.roleId,
  requireFreshClaims: doc.requireFreshClaims,
  maxGroupClaimAgeMs: doc.maxGroupClaimAgeMs,
  enabled: doc.enabled,
  revision: doc.revision,
  updatedBy: doc.updatedBy,
  updatedAt: doc.recordedUpdatedAt,
});

export class IdpGroupMappingsStore {
  private initialised: Promise<void> | null = null;
  private readonly policyRevisions?: PolicyRevisionsStore;
  private readonly now: () => number;

  constructor(
    private readonly docs: IDocumentDatabase,
    options: IdpGroupMappingsStoreOptions = {},
  ) {
    this.policyRevisions = options.policyRevisions;
    this.now = options.now ?? Date.now;
  }

  async ensureSchema(): Promise<void> {
    if (!this.initialised) {
      const pending = this.docs.ensureCollection(COLLECTION, {
        indexes: [
          { path: ['tenantId', 'mappingId'], unique: true },
          { path: ['tenantId', 'providerNamespaceId'] },
          { path: 'tenantId' },
        ],
      });
      this.initialised = pending;
      void pending.catch(() => {
        if (this.initialised === pending) {
          this.initialised = null;
        }
      });
    }
    await this.initialised;
  }

  private target(tx?: IDocumentTransaction): DocumentWriteTarget {
    return tx ?? this.docs;
  }

  async createMapping(
    input: CreateIdpGroupMappingInput,
    options: IdpMappingMutationOptions = {},
  ): Promise<IdpGroupMappingRecord> {
    if (!options.tx) {
      await this.ensureSchema();
    }
    assertValidTargetRole(input.roleId);
    const maxGroupClaimAgeMs = input.maxGroupClaimAgeMs ?? DEFAULT_MAX_GROUP_CLAIM_AGE_MS;
    assertValidMaxAge(maxGroupClaimAgeMs);
    if (!input.providerNamespaceId.trim() || !input.externalGroupId.trim()) {
      throw new GatewayAuthError(
        'KB_RUNTIME_INPUT_INVALID',
        'providerNamespaceId and externalGroupId are required.',
      );
    }

    const projectId = normalizeBindingProjectId(input.scopeType, input.projectId);
    const ts = this.now();
    const store = this.target(options.tx);
    const inserted = await store.insertOne<IdpGroupMappingDoc>(COLLECTION, {
      mappingId: input.mappingId ?? randomUUID(),
      tenantId: input.tenantId,
      providerNamespaceId: input.providerNamespaceId.trim(),
      externalGroupId: input.externalGroupId.trim(),
      scopeType: input.scopeType,
      projectId,
      roleId: input.roleId.trim(),
      requireFreshClaims: input.requireFreshClaims ?? false,
      maxGroupClaimAgeMs,
      enabled: input.enabled ?? true,
      revision: 1,
      updatedBy: input.updatedBy,
      recordedUpdatedAt: ts,
    });

    if (options.bumpRevision !== false && this.policyRevisions) {
      await this.policyRevisions.bumpRevision(input.tenantId, {
        tx: options.tx,
        deferPublish: Boolean(options.tx),
      });
    }
    return docToMapping(inserted);
  }

  async getMapping(
    tenantId: string,
    mappingId: string,
    tx?: IDocumentTransaction,
  ): Promise<IdpGroupMappingRecord | null> {
    if (!tx) {
      await this.ensureSchema();
    }
    const store = this.target(tx);
    const [doc] = await store.find<IdpGroupMappingDoc>(
      COLLECTION,
      { $and: [{ tenantId: { $eq: tenantId } }, { mappingId: { $eq: mappingId } }] },
      { limit: 1 },
    );
    return doc ? docToMapping(doc) : null;
  }

  async updateMapping(
    tenantId: string,
    mappingId: string,
    patch: UpdateIdpGroupMappingInput,
    options: IdpMappingMutationOptions = {},
  ): Promise<IdpGroupMappingRecord> {
    const existing = await this.getMapping(tenantId, mappingId, options.tx);
    if (!existing) {
      throw new GatewayAuthError(
        'KB_RUNTIME_INPUT_INVALID',
        `IdP group mapping "${mappingId}" not found.`,
        { details: { field: 'mappingId' } },
      );
    }

    const nextRoleId = patch.roleId !== undefined ? patch.roleId.trim() : existing.roleId;
    assertValidTargetRole(nextRoleId);

    const nextScopeType = patch.scopeType ?? existing.scopeType;
    const nextProjectId =
      patch.projectId !== undefined || patch.scopeType !== undefined
        ? normalizeBindingProjectId(nextScopeType, patch.projectId ?? existing.projectId)
        : existing.projectId;
    const nextMaxAge = patch.maxGroupClaimAgeMs ?? existing.maxGroupClaimAgeMs;
    assertValidMaxAge(nextMaxAge);

    const ts = this.now();
    const store = this.target(options.tx);
    const updated = await store.updateOne<IdpGroupMappingDoc>(
      COLLECTION,
      { $and: [{ tenantId: { $eq: tenantId } }, { mappingId: { $eq: mappingId } }] },
      {
        $set: {
          providerNamespaceId:
            patch.providerNamespaceId !== undefined
              ? patch.providerNamespaceId.trim()
              : existing.providerNamespaceId,
          externalGroupId:
            patch.externalGroupId !== undefined
              ? patch.externalGroupId.trim()
              : existing.externalGroupId,
          scopeType: nextScopeType,
          projectId: nextProjectId,
          roleId: nextRoleId,
          requireFreshClaims: patch.requireFreshClaims ?? existing.requireFreshClaims,
          maxGroupClaimAgeMs: nextMaxAge,
          enabled: patch.enabled ?? existing.enabled,
          updatedBy: patch.updatedBy,
          recordedUpdatedAt: ts,
        },
        $inc: { revision: 1 },
      },
    );
    if (!updated) {
      throw new Error(`idp-group-mappings-store: updateOne missed mapping "${mappingId}"`);
    }

    if (options.bumpRevision !== false && this.policyRevisions) {
      await this.policyRevisions.bumpRevision(tenantId, {
        tx: options.tx,
        deferPublish: Boolean(options.tx),
      });
    }
    return docToMapping(updated);
  }

  async setEnabled(
    tenantId: string,
    mappingId: string,
    enabled: boolean,
    updatedBy: string,
    options: IdpMappingMutationOptions = {},
  ): Promise<IdpGroupMappingRecord> {
    return this.updateMapping(tenantId, mappingId, { enabled, updatedBy }, options);
  }

  /**
   * Disable every enabled mapping bound to `providerNamespaceId` (used when a
   * UI-managed provider is deleted so stale grants never reactivate, `S-507.11`).
   */
  async disableMappingsForNamespace(
    tenantId: string,
    providerNamespaceId: string,
    updatedBy: string,
    options: IdpMappingMutationOptions = {},
  ): Promise<number> {
    if (!options.tx) {
      await this.ensureSchema();
    }
    const existing = await this.listMappings(tenantId, {
      providerNamespaceId,
      enabledOnly: true,
      tx: options.tx,
    });
    if (existing.length === 0) {
      return 0;
    }
    const store = this.target(options.tx);
    const ts = this.now();
    let disabledCount = 0;
    for (const mapping of existing) {
      const updated = await store.updateOne<IdpGroupMappingDoc>(
        COLLECTION,
        {
          $and: [
            { tenantId: { $eq: tenantId } },
            { mappingId: { $eq: mapping.mappingId } },
            { enabled: { $eq: true } },
          ],
        },
        {
          $set: {
            enabled: false,
            updatedBy,
            recordedUpdatedAt: ts,
          },
          $inc: { revision: 1 },
        },
      );
      if (updated) {
        disabledCount += 1;
      }
    }
    if (disabledCount > 0 && options.bumpRevision !== false && this.policyRevisions) {
      await this.policyRevisions.bumpRevision(tenantId, {
        tx: options.tx,
        deferPublish: Boolean(options.tx),
      });
    }
    return disabledCount;
  }

  async deleteMapping(
    tenantId: string,
    mappingId: string,
    options: IdpMappingMutationOptions = {},
  ): Promise<boolean> {
    if (!options.tx) {
      await this.ensureSchema();
    }
    const store = this.target(options.tx);
    const deleted = await store.deleteMany<IdpGroupMappingDoc>(COLLECTION, {
      $and: [{ tenantId: { $eq: tenantId } }, { mappingId: { $eq: mappingId } }],
    });
    if (deleted > 0 && options.bumpRevision !== false && this.policyRevisions) {
      await this.policyRevisions.bumpRevision(tenantId, {
        tx: options.tx,
        deferPublish: Boolean(options.tx),
      });
    }
    return deleted > 0;
  }

  async listMappings(
    tenantId: string,
    options: {
      readonly providerNamespaceId?: string;
      readonly enabledOnly?: boolean;
      readonly tx?: IDocumentTransaction;
    } = {},
  ): Promise<IdpGroupMappingRecord[]> {
    if (!options.tx) {
      await this.ensureSchema();
    }
    const store = this.target(options.tx);
    const clauses: DocumentFilter<IdpGroupMappingDoc>[] = [{ tenantId: { $eq: tenantId } }];
    if (options.providerNamespaceId !== undefined) {
      clauses.push({ providerNamespaceId: { $eq: options.providerNamespaceId } });
    }
    if (options.enabledOnly) {
      clauses.push({ enabled: { $eq: true } });
    }
    const filter: DocumentFilter<IdpGroupMappingDoc> =
      clauses.length === 1 ? clauses[0]! : { $and: clauses };
    const docs = await store.find<IdpGroupMappingDoc>(COLLECTION, filter);
    return docs.map(docToMapping);
  }
}
