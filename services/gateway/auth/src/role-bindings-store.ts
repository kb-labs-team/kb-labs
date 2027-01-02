/**
 * @module @kb-labs/gateway-auth/role-bindings-store
 *
 * Provenanced organization and project role bindings (`role_bindings`, ADR-0063 §2.3, §4.2).
 *
 * Uniqueness invariant:
 * `(tenantId, scopeType, projectId, userId, roleId, originType, originRef)` is unique so
 * independent IdP group mappings (`M1`, `M2`) and manual grants coexist cleanly without
 * overwriting or prematurely revoking one another (`S-399.5`, `S-399.12`).
 */

import { randomUUID } from 'node:crypto';
import type {
  BaseDocument,
  DocumentFilter,
  IDocumentDatabase,
  IDocumentTransaction,
} from '@kb-labs/core-platform/adapters';
import type { MembershipsStore } from './memberships-store.js';
import type { PolicyRevisionsStore } from './policy-revisions-store.js';
import { BUILTIN_ROLE_IDS } from './roles-store.js';
import { isUniqueIndexConflict } from './store-errors.js';
import type { DocumentWriteTarget } from './tx-runner.js';

const COLLECTION = 'role_bindings';
export const ORG_SCOPE_PROJECT_ID = '_org' as const;

export type RoleBindingScopeType = 'organization' | 'project';
export type RoleBindingOriginType = 'system' | 'manual' | 'idp-sync';

export interface RoleBindingRecord {
  bindingId: string;
  tenantId: string;
  scopeType: RoleBindingScopeType;
  projectId: string;
  userId: string;
  roleId: string;
  originType: RoleBindingOriginType;
  originRef: string;
  grantedBy: string;
  createdAt: number;
}

interface RoleBindingDoc extends BaseDocument {
  bindingId: string;
  tenantId: string;
  scopeType: RoleBindingScopeType;
  projectId: string;
  userId: string;
  roleId: string;
  originType: RoleBindingOriginType;
  originRef: string;
  grantedBy: string;
  recordedCreatedAt: number;
}

export interface AddRoleBindingInput {
  readonly bindingId?: string;
  readonly tenantId: string;
  readonly scopeType: RoleBindingScopeType;
  readonly projectId?: string;
  readonly userId: string;
  readonly roleId: string;
  readonly originType: RoleBindingOriginType;
  readonly originRef?: string;
  readonly grantedBy: string;
}

export interface RoleBindingMutationOptions {
  readonly tx?: IDocumentTransaction;
  readonly bumpRevision?: boolean;
}

export interface RoleBindingsStoreOptions {
  readonly policyRevisions?: PolicyRevisionsStore;
  readonly legacyMemberships?: MembershipsStore;
  readonly now?: () => number;
}

export function normalizeBindingProjectId(
  scopeType: RoleBindingScopeType,
  projectId?: string,
): string {
  if (scopeType === 'organization') {
    return ORG_SCOPE_PROJECT_ID;
  }
  const trimmed = (projectId ?? '').trim();
  if (!trimmed || trimmed === ORG_SCOPE_PROJECT_ID) {
    throw new Error('role-bindings-store: project-scoped binding requires a non-empty projectId');
  }
  return trimmed;
}

const docToBinding = (doc: RoleBindingDoc): RoleBindingRecord => ({
  bindingId: doc.bindingId,
  tenantId: doc.tenantId,
  scopeType: doc.scopeType,
  projectId: doc.projectId,
  userId: doc.userId,
  roleId: doc.roleId,
  originType: doc.originType,
  originRef: doc.originRef,
  grantedBy: doc.grantedBy,
  createdAt: doc.recordedCreatedAt,
});

export class RoleBindingsStore {
  private initialised: Promise<void> | null = null;
  private readonly policyRevisions?: PolicyRevisionsStore;
  private readonly legacyMemberships?: MembershipsStore;
  private readonly now: () => number;

  constructor(
    private readonly docs: IDocumentDatabase,
    options: RoleBindingsStoreOptions = {},
  ) {
    this.policyRevisions = options.policyRevisions;
    this.legacyMemberships = options.legacyMemberships;
    this.now = options.now ?? Date.now;
  }

  async ensureSchema(): Promise<void> {
    if (!this.initialised) {
      const pending = this.docs.ensureCollection(COLLECTION, {
        indexes: [
          { path: 'bindingId', unique: true },
          {
            path: [
              'tenantId',
              'scopeType',
              'projectId',
              'userId',
              'roleId',
              'originType',
              'originRef',
            ],
            unique: true,
          },
          { path: ['tenantId', 'userId'] },
          { path: ['tenantId', 'projectId'] },
          { path: ['tenantId', 'roleId'] },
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

  async addBinding(
    input: AddRoleBindingInput,
    options: RoleBindingMutationOptions = {},
  ): Promise<RoleBindingRecord> {
    if (!options.tx) {
      await this.ensureSchema();
    }
    const store = this.target(options.tx);
    const projectId = normalizeBindingProjectId(input.scopeType, input.projectId);
    const originRef = input.originRef ?? input.originType;
    const ts = this.now();

    const [existing] = await store.find<RoleBindingDoc>(
      COLLECTION,
      {
        $and: [
          { tenantId: { $eq: input.tenantId } },
          { scopeType: { $eq: input.scopeType } },
          { projectId: { $eq: projectId } },
          { userId: { $eq: input.userId } },
          { roleId: { $eq: input.roleId } },
          { originType: { $eq: input.originType } },
          { originRef: { $eq: originRef } },
        ],
      },
      { limit: 1 },
    );
    if (existing) {
      return docToBinding(existing);
    }

    try {
      const inserted = await store.insertOne<RoleBindingDoc>(COLLECTION, {
        bindingId: input.bindingId ?? randomUUID(),
        tenantId: input.tenantId,
        scopeType: input.scopeType,
        projectId,
        userId: input.userId,
        roleId: input.roleId,
        originType: input.originType,
        originRef,
        grantedBy: input.grantedBy,
        recordedCreatedAt: ts,
      });
      if (options.bumpRevision !== false && this.policyRevisions) {
        await this.policyRevisions.bumpRevision(input.tenantId, {
          tx: options.tx,
          deferPublish: Boolean(options.tx),
        });
      }
      return docToBinding(inserted);
    } catch (error) {
      if (!isUniqueIndexConflict(error)) {
        throw error;
      }
      const [raced] = await store.find<RoleBindingDoc>(
        COLLECTION,
        {
          $and: [
            { tenantId: { $eq: input.tenantId } },
            { scopeType: { $eq: input.scopeType } },
            { projectId: { $eq: projectId } },
            { userId: { $eq: input.userId } },
            { roleId: { $eq: input.roleId } },
            { originType: { $eq: input.originType } },
            { originRef: { $eq: originRef } },
          ],
        },
        { limit: 1 },
      );
      if (raced) {
        return docToBinding(raced);
      }
      throw error;
    }
  }

  async removeBinding(
    filter: {
      readonly tenantId: string;
      readonly scopeType: RoleBindingScopeType;
      readonly projectId?: string;
      readonly userId: string;
      readonly roleId: string;
      readonly originType?: RoleBindingOriginType;
      readonly originRef?: string;
    },
    options: RoleBindingMutationOptions = {},
  ): Promise<number> {
    if (!options.tx) {
      await this.ensureSchema();
    }
    const store = this.target(options.tx);
    const projectId = normalizeBindingProjectId(filter.scopeType, filter.projectId);
    const clauses: DocumentFilter<RoleBindingDoc>[] = [
      { tenantId: { $eq: filter.tenantId } },
      { scopeType: { $eq: filter.scopeType } },
      { projectId: { $eq: projectId } },
      { userId: { $eq: filter.userId } },
      { roleId: { $eq: filter.roleId } },
    ];
    if (filter.originType !== undefined) {
      clauses.push({ originType: { $eq: filter.originType } });
    }
    if (filter.originRef !== undefined) {
      clauses.push({ originRef: { $eq: filter.originRef } });
    }
    const removed = await store.deleteMany<RoleBindingDoc>(COLLECTION, { $and: clauses });
    if (removed > 0 && options.bumpRevision !== false && this.policyRevisions) {
      await this.policyRevisions.bumpRevision(filter.tenantId, {
        tx: options.tx,
        deferPublish: Boolean(options.tx),
      });
    }
    return removed;
  }

  async removeById(
    tenantId: string,
    bindingId: string,
    options: RoleBindingMutationOptions = {},
  ): Promise<boolean> {
    if (!options.tx) {
      await this.ensureSchema();
    }
    const store = this.target(options.tx);
    const removed = await store.deleteMany<RoleBindingDoc>(COLLECTION, {
      $and: [{ tenantId: { $eq: tenantId } }, { bindingId: { $eq: bindingId } }],
    });
    if (removed > 0 && options.bumpRevision !== false && this.policyRevisions) {
      await this.policyRevisions.bumpRevision(tenantId, {
        tx: options.tx,
        deferPublish: Boolean(options.tx),
      });
    }
    return removed > 0;
  }

  /**
   * Replace ONLY `originType: 'manual'` bindings for `(tenantId, scopeType, projectId, userId)`,
   * leaving `idp-sync` and `system` bindings completely untouched (`S-399.5`, `S-401.7`).
   */
  async setManualRolesForScope(
    input: {
      readonly tenantId: string;
      readonly scopeType: RoleBindingScopeType;
      readonly projectId?: string;
      readonly userId: string;
      readonly roleIds: readonly string[];
      readonly grantedBy: string;
      readonly originRef?: string;
    },
    options: RoleBindingMutationOptions = {},
  ): Promise<RoleBindingRecord[]> {
    if (!options.tx) {
      await this.ensureSchema();
    }
    const store = this.target(options.tx);
    const projectId = normalizeBindingProjectId(input.scopeType, input.projectId);
    const originRef = input.originRef ?? 'manual';

    const currentManual = await store.find<RoleBindingDoc>(COLLECTION, {
      $and: [
        { tenantId: { $eq: input.tenantId } },
        { scopeType: { $eq: input.scopeType } },
        { projectId: { $eq: projectId } },
        { userId: { $eq: input.userId } },
        { originType: { $eq: 'manual' } },
      ],
    });

    const desired = new Set(input.roleIds);
    let mutated = false;

    for (const row of currentManual) {
      if (!desired.has(row.roleId)) {
        await store.deleteMany<RoleBindingDoc>(COLLECTION, {
          bindingId: { $eq: row.bindingId },
        });
        mutated = true;
      }
    }

    const existingRoleIds = new Set(currentManual.map((r) => r.roleId));
    for (const roleId of desired) {
      if (!existingRoleIds.has(roleId)) {
        await this.addBinding(
          {
            tenantId: input.tenantId,
            scopeType: input.scopeType,
            projectId,
            userId: input.userId,
            roleId,
            originType: 'manual',
            originRef,
            grantedBy: input.grantedBy,
          },
          { tx: options.tx, bumpRevision: false },
        );
        mutated = true;
      }
    }

    if (mutated && options.bumpRevision !== false && this.policyRevisions) {
      await this.policyRevisions.bumpRevision(input.tenantId, {
        tx: options.tx,
        deferPublish: Boolean(options.tx),
      });
    }

    const finalDocs = await store.find<RoleBindingDoc>(COLLECTION, {
      $and: [
        { tenantId: { $eq: input.tenantId } },
        { scopeType: { $eq: input.scopeType } },
        { projectId: { $eq: projectId } },
        { userId: { $eq: input.userId } },
        { originType: { $eq: 'manual' } },
      ],
    });
    return finalDocs.map(docToBinding);
  }

  async listBindingsForUser(
    tenantId: string,
    userId: string,
    options: {
      readonly scopeType?: RoleBindingScopeType;
      readonly projectId?: string;
      readonly includeLegacyFallback?: boolean;
      readonly tx?: IDocumentTransaction;
    } = {},
  ): Promise<RoleBindingRecord[]> {
    if (!options.tx) {
      await this.ensureSchema();
    }
    const store = this.target(options.tx);
    const clauses: DocumentFilter<RoleBindingDoc>[] = [
      { tenantId: { $eq: tenantId } },
      { userId: { $eq: userId } },
    ];
    if (options.scopeType !== undefined) {
      clauses.push({ scopeType: { $eq: options.scopeType } });
    }
    if (options.projectId !== undefined) {
      clauses.push({ projectId: { $eq: options.projectId } });
    }

    const docs = await store.find<RoleBindingDoc>(COLLECTION, { $and: clauses });
    const bindings = docs.map(docToBinding);

    // Optional backward-compatible bridge for legacy MembershipsStore reads
    if (
      options.includeLegacyFallback !== false &&
      this.legacyMemberships &&
      !options.tx &&
      !bindings.some((b) => b.scopeType === 'organization') &&
      (options.scopeType === undefined || options.scopeType === 'organization')
    ) {
      const legacy = (await this.legacyMemberships.listByUser(userId)).find(
        (m) => m.tenantId === tenantId,
      );
      if (legacy) {
        const mappedRoleId =
          legacy.groupId === 'tenant-admin'
            ? BUILTIN_ROLE_IDS.ORG_ADMIN
            : BUILTIN_ROLE_IDS.ORG_MEMBER;
        bindings.push({
          bindingId: `legacy:${tenantId}:${userId}`,
          tenantId,
          scopeType: 'organization',
          projectId: ORG_SCOPE_PROJECT_ID,
          userId,
          roleId: mappedRoleId,
          originType: 'system',
          originRef: 'legacy-memberships-bridge',
          grantedBy: 'system',
          createdAt: legacy.createdAt,
        });
      }
    }

    return bindings;
  }

  async listBindingsByTenant(
    tenantId: string,
    options: {
      readonly scopeType?: RoleBindingScopeType;
      readonly projectId?: string;
      readonly roleId?: string;
      readonly originType?: RoleBindingOriginType;
      readonly originRef?: string;
      readonly tx?: IDocumentTransaction;
    } = {},
  ): Promise<RoleBindingRecord[]> {
    if (!options.tx) {
      await this.ensureSchema();
    }
    const store = this.target(options.tx);
    const clauses: DocumentFilter<RoleBindingDoc>[] = [{ tenantId: { $eq: tenantId } }];
    if (options.scopeType !== undefined) {
      clauses.push({ scopeType: { $eq: options.scopeType } });
    }
    if (options.projectId !== undefined) {
      clauses.push({ projectId: { $eq: options.projectId } });
    }
    if (options.roleId !== undefined) {
      clauses.push({ roleId: { $eq: options.roleId } });
    }
    if (options.originType !== undefined) {
      clauses.push({ originType: { $eq: options.originType } });
    }
    if (options.originRef !== undefined) {
      clauses.push({ originRef: { $eq: options.originRef } });
    }
    const filter: DocumentFilter<RoleBindingDoc> =
      clauses.length === 1 ? clauses[0]! : { $and: clauses };
    const docs = await store.find<RoleBindingDoc>(COLLECTION, filter);
    return docs.map(docToBinding);
  }

  async removeAllForUser(
    tenantId: string,
    userId: string,
    options: RoleBindingMutationOptions = {},
  ): Promise<number> {
    if (!options.tx) {
      await this.ensureSchema();
    }
    const store = this.target(options.tx);
    const removed = await store.deleteMany<RoleBindingDoc>(COLLECTION, {
      $and: [{ tenantId: { $eq: tenantId } }, { userId: { $eq: userId } }],
    });
    if (removed > 0 && options.bumpRevision !== false && this.policyRevisions) {
      await this.policyRevisions.bumpRevision(tenantId, {
        tx: options.tx,
        deferPublish: Boolean(options.tx),
      });
    }
    return removed;
  }
}
