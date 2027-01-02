/**
 * @module @kb-labs/gateway-auth/project-memberships-store
 *
 * Project membership policy (`project_memberships`), project visibility
 * (`projects_access`), and tenant RBAC defaults (`tenant_rbac_settings`)
 * per ADR-0063 §4.2.
 */

import type {
  BaseDocument,
  IDocumentDatabase,
  IDocumentTransaction,
} from '@kb-labs/core-platform/adapters';
import type { PolicyRevisionsStore } from './policy-revisions-store.js';
import { BUILTIN_ROLE_IDS } from './roles-store.js';
import type { DocumentWriteTarget } from './tx-runner.js';

const MEMBERSHIPS_COLLECTION = 'project_memberships';
const PROJECTS_ACCESS_COLLECTION = 'projects_access';
const TENANT_SETTINGS_COLLECTION = 'tenant_rbac_settings';

export type ProjectMembershipMode = 'inherit' | 'explicit';
export type ProjectVisibility = 'organization' | 'private';

export interface ProjectMembershipRecord {
  tenantId: string;
  projectId: string;
  userId: string;
  mode: ProjectMembershipMode;
  blockIdpSync: boolean;
  revision: number;
  updatedAt: number;
  updatedBy: string;
}

interface ProjectMembershipDoc extends BaseDocument {
  tenantId: string;
  projectId: string;
  userId: string;
  mode: ProjectMembershipMode;
  blockIdpSync: boolean;
  revision: number;
  recordedUpdatedAt: number;
  updatedBy: string;
}

export interface ProjectAccessRecord {
  tenantId: string;
  projectId: string;
  visibility: ProjectVisibility;
  deleted?: boolean;
  updatedAt: number;
}

interface ProjectAccessDoc extends BaseDocument {
  tenantId: string;
  projectId: string;
  visibility: ProjectVisibility;
  deleted?: boolean;
  recordedUpdatedAt: number;
}

export interface TenantRbacSettingsRecord {
  tenantId: string;
  defaultProjectRoleId: string;
  localSimulatePermissions?: string[];
}

interface TenantRbacSettingsDoc extends BaseDocument {
  tenantId: string;
  defaultProjectRoleId: string;
  localSimulatePermissions?: string[];
}

export interface SetProjectMembershipInput {
  readonly tenantId: string;
  readonly projectId: string;
  readonly userId: string;
  readonly mode: ProjectMembershipMode;
  readonly blockIdpSync?: boolean;
  readonly updatedBy: string;
}

export interface ProjectMembershipMutationOptions {
  readonly tx?: IDocumentTransaction;
  readonly bumpRevision?: boolean;
}

export interface ProjectMembershipsStoreOptions {
  readonly policyRevisions?: PolicyRevisionsStore;
  readonly now?: () => number;
}

const docToMembership = (doc: ProjectMembershipDoc): ProjectMembershipRecord => ({
  tenantId: doc.tenantId,
  projectId: doc.projectId,
  userId: doc.userId,
  mode: doc.mode,
  blockIdpSync: doc.blockIdpSync,
  revision: doc.revision,
  updatedAt: doc.recordedUpdatedAt,
  updatedBy: doc.updatedBy,
});

const docToProjectAccess = (doc: ProjectAccessDoc): ProjectAccessRecord => ({
  tenantId: doc.tenantId,
  projectId: doc.projectId,
  visibility: doc.visibility,
  ...(doc.deleted !== undefined ? { deleted: doc.deleted } : {}),
  updatedAt: doc.recordedUpdatedAt,
});

const docToSettings = (doc: TenantRbacSettingsDoc): TenantRbacSettingsRecord => ({
  tenantId: doc.tenantId,
  defaultProjectRoleId: doc.defaultProjectRoleId,
  ...(doc.localSimulatePermissions !== undefined
    ? { localSimulatePermissions: [...doc.localSimulatePermissions] }
    : {}),
});

export class ProjectMembershipsStore {
  private initialised: Promise<void> | null = null;
  private readonly policyRevisions?: PolicyRevisionsStore;
  private readonly now: () => number;

  constructor(
    private readonly docs: IDocumentDatabase,
    options: ProjectMembershipsStoreOptions = {},
  ) {
    this.policyRevisions = options.policyRevisions;
    this.now = options.now ?? Date.now;
  }

  async ensureSchema(): Promise<void> {
    if (!this.initialised) {
      const pending = (async () => {
        await this.docs.ensureCollection(MEMBERSHIPS_COLLECTION, {
          indexes: [
            { path: ['tenantId', 'projectId', 'userId'], unique: true },
            { path: ['tenantId', 'projectId'] },
            { path: ['tenantId', 'userId'] },
          ],
        });
        await this.docs.ensureCollection(PROJECTS_ACCESS_COLLECTION, {
          indexes: [
            { path: ['tenantId', 'projectId'], unique: true },
            { path: 'tenantId' },
          ],
        });
        await this.docs.ensureCollection(TENANT_SETTINGS_COLLECTION, {
          indexes: [{ path: 'tenantId', unique: true }],
        });
      })();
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

  async getMembership(
    tenantId: string,
    projectId: string,
    userId: string,
    tx?: IDocumentTransaction,
  ): Promise<ProjectMembershipRecord | null> {
    if (!tx) {
      await this.ensureSchema();
    }
    const store = this.target(tx);
    const [doc] = await store.find<ProjectMembershipDoc>(
      MEMBERSHIPS_COLLECTION,
      {
        $and: [
          { tenantId: { $eq: tenantId } },
          { projectId: { $eq: projectId } },
          { userId: { $eq: userId } },
        ],
      },
      { limit: 1 },
    );
    return doc ? docToMembership(doc) : null;
  }

  async getEffectivePolicy(
    tenantId: string,
    projectId: string,
    userId: string,
    tx?: IDocumentTransaction,
  ): Promise<ProjectMembershipRecord> {
    const persisted = await this.getMembership(tenantId, projectId, userId, tx);
    if (persisted) {
      return persisted;
    }
    return {
      tenantId,
      projectId,
      userId,
      mode: 'inherit',
      blockIdpSync: false,
      revision: 0,
      updatedAt: 0,
      updatedBy: 'system',
    };
  }

  async setMembership(
    input: SetProjectMembershipInput,
    options: ProjectMembershipMutationOptions = {},
  ): Promise<ProjectMembershipRecord> {
    if (!options.tx) {
      await this.ensureSchema();
    }
    const store = this.target(options.tx);
    const ts = this.now();
    const existing = await this.getMembership(
      input.tenantId,
      input.projectId,
      input.userId,
      options.tx,
    );
    const blockIdpSync =
      input.blockIdpSync ??
      (input.mode === 'inherit' ? false : (existing?.blockIdpSync ?? false));

    let result: ProjectMembershipDoc | null;
    if (existing) {
      result = await store.updateOne<ProjectMembershipDoc>(
        MEMBERSHIPS_COLLECTION,
        {
          $and: [
            { tenantId: { $eq: input.tenantId } },
            { projectId: { $eq: input.projectId } },
            { userId: { $eq: input.userId } },
          ],
        },
        {
          $set: {
            mode: input.mode,
            blockIdpSync,
            recordedUpdatedAt: ts,
            updatedBy: input.updatedBy,
          },
          $inc: { revision: 1 },
        },
      );
    } else {
      result = await store.insertOne<ProjectMembershipDoc>(MEMBERSHIPS_COLLECTION, {
        tenantId: input.tenantId,
        projectId: input.projectId,
        userId: input.userId,
        mode: input.mode,
        blockIdpSync,
        revision: 1,
        recordedUpdatedAt: ts,
        updatedBy: input.updatedBy,
      });
    }

    if (!result) {
      throw new Error('project-memberships-store: failed to persist membership policy');
    }

    if (options.bumpRevision !== false && this.policyRevisions) {
      await this.policyRevisions.bumpRevision(input.tenantId, {
        tx: options.tx,
        deferPublish: Boolean(options.tx),
      });
    }
    return docToMembership(result);
  }

  /**
   * Explicitly exclude a user from a project (`mode: 'explicit', blockIdpSync: true`).
   * Callers should also clear manual project bindings via `RoleBindingsStore`.
   */
  async excludeFromProject(
    tenantId: string,
    projectId: string,
    userId: string,
    updatedBy: string,
    options: ProjectMembershipMutationOptions = {},
  ): Promise<ProjectMembershipRecord> {
    return this.setMembership(
      {
        tenantId,
        projectId,
        userId,
        mode: 'explicit',
        blockIdpSync: true,
        updatedBy,
      },
      options,
    );
  }

  /**
   * Restore project inheritance (`mode: 'inherit', blockIdpSync: false`, ADR-0063 §4.2).
   */
  async restoreInheritance(
    tenantId: string,
    projectId: string,
    userId: string,
    updatedBy: string,
    options: ProjectMembershipMutationOptions = {},
  ): Promise<ProjectMembershipRecord> {
    return this.setMembership(
      {
        tenantId,
        projectId,
        userId,
        mode: 'inherit',
        blockIdpSync: false,
        updatedBy,
      },
      options,
    );
  }

  async listProjectMemberships(
    tenantId: string,
    projectId: string,
    tx?: IDocumentTransaction,
  ): Promise<ProjectMembershipRecord[]> {
    if (!tx) {
      await this.ensureSchema();
    }
    const store = this.target(tx);
    const docs = await store.find<ProjectMembershipDoc>(MEMBERSHIPS_COLLECTION, {
      $and: [{ tenantId: { $eq: tenantId } }, { projectId: { $eq: projectId } }],
    });
    return docs.map(docToMembership);
  }

  async listUserMemberships(
    tenantId: string,
    userId: string,
    tx?: IDocumentTransaction,
  ): Promise<ProjectMembershipRecord[]> {
    if (!tx) {
      await this.ensureSchema();
    }
    const store = this.target(tx);
    const docs = await store.find<ProjectMembershipDoc>(MEMBERSHIPS_COLLECTION, {
      $and: [{ tenantId: { $eq: tenantId } }, { userId: { $eq: userId } }],
    });
    return docs.map(docToMembership);
  }

  // ── Project Visibility (`projects_access`) ────────────────────────────────

  async getProjectAccess(
    tenantId: string,
    projectId: string,
    tx?: IDocumentTransaction,
  ): Promise<ProjectAccessRecord | null> {
    if (!tx) {
      await this.ensureSchema();
    }
    const store = this.target(tx);
    const [doc] = await store.find<ProjectAccessDoc>(
      PROJECTS_ACCESS_COLLECTION,
      { $and: [{ tenantId: { $eq: tenantId } }, { projectId: { $eq: projectId } }] },
      { limit: 1 },
    );
    return doc ? docToProjectAccess(doc) : null;
  }

  async setProjectVisibility(
    tenantId: string,
    projectId: string,
    visibility: ProjectVisibility,
    options: ProjectMembershipMutationOptions = {},
  ): Promise<ProjectAccessRecord> {
    if (!options.tx) {
      await this.ensureSchema();
    }
    const store = this.target(options.tx);
    const ts = this.now();
    const existing = await this.getProjectAccess(tenantId, projectId, options.tx);
    let doc: ProjectAccessDoc | null;
    if (existing) {
      doc = await store.updateOne<ProjectAccessDoc>(
        PROJECTS_ACCESS_COLLECTION,
        { $and: [{ tenantId: { $eq: tenantId } }, { projectId: { $eq: projectId } }] },
        { $set: { visibility, deleted: false, recordedUpdatedAt: ts } },
      );
    } else {
      doc = await store.insertOne<ProjectAccessDoc>(PROJECTS_ACCESS_COLLECTION, {
        tenantId,
        projectId,
        visibility,
        deleted: false,
        recordedUpdatedAt: ts,
      });
    }
    if (!doc) {
      throw new Error('project-memberships-store: failed to persist project visibility');
    }
    if (options.bumpRevision !== false && this.policyRevisions) {
      await this.policyRevisions.bumpRevision(tenantId, {
        tx: options.tx,
        deferPublish: Boolean(options.tx),
      });
    }
    return docToProjectAccess(doc);
  }

  /**
   * Mark a project as deleted so IdP group mappings and stale credentials
   * targeting it confer zero authority (`S-399.13`).
   */
  async markProjectDeleted(
    tenantId: string,
    projectId: string,
    options: ProjectMembershipMutationOptions = {},
  ): Promise<void> {
    if (!options.tx) {
      await this.ensureSchema();
    }
    const store = this.target(options.tx);
    const ts = this.now();
    const existing = await this.getProjectAccess(tenantId, projectId, options.tx);
    if (existing) {
      await store.updateOne<ProjectAccessDoc>(
        PROJECTS_ACCESS_COLLECTION,
        { $and: [{ tenantId: { $eq: tenantId } }, { projectId: { $eq: projectId } }] },
        { $set: { deleted: true, recordedUpdatedAt: ts } },
      );
    } else {
      await store.insertOne<ProjectAccessDoc>(PROJECTS_ACCESS_COLLECTION, {
        tenantId,
        projectId,
        visibility: 'private',
        deleted: true,
        recordedUpdatedAt: ts,
      });
    }
    if (options.bumpRevision !== false && this.policyRevisions) {
      await this.policyRevisions.bumpRevision(tenantId, {
        tx: options.tx,
        deferPublish: Boolean(options.tx),
      });
    }
  }

  async listProjectsAccess(
    tenantId: string,
    options: { includeDeleted?: boolean; tx?: IDocumentTransaction } = {},
  ): Promise<ProjectAccessRecord[]> {
    if (!options.tx) {
      await this.ensureSchema();
    }
    const store = this.target(options.tx);
    const docs = await store.find<ProjectAccessDoc>(PROJECTS_ACCESS_COLLECTION, {
      tenantId: { $eq: tenantId },
    });
    const mapped = docs.map(docToProjectAccess);
    return options.includeDeleted ? mapped : mapped.filter((p) => p.deleted !== true);
  }

  // ── Tenant RBAC Settings (`tenant_rbac_settings`) ─────────────────────────

  async getTenantSettings(
    tenantId: string,
    tx?: IDocumentTransaction,
  ): Promise<TenantRbacSettingsRecord> {
    if (!tx) {
      await this.ensureSchema();
    }
    const store = this.target(tx);
    const [doc] = await store.find<TenantRbacSettingsDoc>(
      TENANT_SETTINGS_COLLECTION,
      { tenantId: { $eq: tenantId } },
      { limit: 1 },
    );
    if (doc) {
      return docToSettings(doc);
    }
    return {
      tenantId,
      defaultProjectRoleId: BUILTIN_ROLE_IDS.DEVELOPER,
    };
  }

  async updateTenantSettings(
    tenantId: string,
    patch: {
      readonly defaultProjectRoleId?: string;
      readonly localSimulatePermissions?: readonly string[] | null;
    },
    options: ProjectMembershipMutationOptions = {},
  ): Promise<TenantRbacSettingsRecord> {
    if (!options.tx) {
      await this.ensureSchema();
    }
    const store = this.target(options.tx);
    const current = await this.getTenantSettings(tenantId, options.tx);
    const [existingDoc] = await store.find<TenantRbacSettingsDoc>(
      TENANT_SETTINGS_COLLECTION,
      { tenantId: { $eq: tenantId } },
      { limit: 1 },
    );

    const nextDefaultRole = patch.defaultProjectRoleId ?? current.defaultProjectRoleId;
    const nextSimulate =
      patch.localSimulatePermissions === null
        ? undefined
        : patch.localSimulatePermissions !== undefined
          ? [...patch.localSimulatePermissions]
          : current.localSimulatePermissions;

    let saved: TenantRbacSettingsDoc | null;
    if (existingDoc) {
      saved = await store.updateOne<TenantRbacSettingsDoc>(
        TENANT_SETTINGS_COLLECTION,
        { tenantId: { $eq: tenantId } },
        nextSimulate !== undefined
          ? {
              $set: {
                defaultProjectRoleId: nextDefaultRole,
                localSimulatePermissions: nextSimulate,
              },
            }
          : {
              $set: { defaultProjectRoleId: nextDefaultRole },
              $unset: { localSimulatePermissions: 1 },
            },
      );
    } else {
      saved = await store.insertOne<TenantRbacSettingsDoc>(TENANT_SETTINGS_COLLECTION, {
        tenantId,
        defaultProjectRoleId: nextDefaultRole,
        ...(nextSimulate !== undefined ? { localSimulatePermissions: nextSimulate } : {}),
      });
    }

    if (!saved) {
      throw new Error('project-memberships-store: failed to update tenant RBAC settings');
    }
    if (options.bumpRevision !== false && this.policyRevisions) {
      await this.policyRevisions.bumpRevision(tenantId, {
        tx: options.tx,
        deferPublish: Boolean(options.tx),
      });
    }
    return docToSettings(saved);
  }
}
