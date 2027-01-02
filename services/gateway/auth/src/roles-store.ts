/**
 * @module @kb-labs/gateway-auth/roles-store
 *
 * Built-in and custom RBAC role definitions per tenant (`roles`, ADR-0063 §3–§4).
 */

import {
  PERMISSIONS,
  WILDCARD_PERMISSION,
  isPlatformPermissionId,
} from '@kb-labs/core-contracts';
import type {
  BaseDocument,
  IDocumentDatabase,
  IDocumentTransaction,
} from '@kb-labs/core-platform/adapters';
import type { PolicyRevisionsStore } from './policy-revisions-store.js';
import { GatewayAuthError } from './rbac-errors.js';
import { isUniqueIndexConflict } from './store-errors.js';
import type { DocumentWriteTarget } from './tx-runner.js';

const COLLECTION = 'roles';

export type RoleScope = 'organization' | 'project';

export const BUILTIN_ROLE_IDS = Object.freeze({
  SYSTEM_OWNER: 'system:owner',
  ORG_ADMIN: 'org-admin',
  ORG_MEMBER: 'org-member',
  GUEST: 'guest',
  REGISTRY_AUTHOR: 'registry-author',
  PROJECT_ADMIN: 'project-admin',
  DEVELOPER: 'developer',
  VIEWER: 'viewer',
} as const);

export type BuiltInRoleId = (typeof BUILTIN_ROLE_IDS)[keyof typeof BUILTIN_ROLE_IDS];

export const ORG_ADMIN_DEFAULT_PERMISSIONS: readonly string[] = Object.freeze(
  Object.values(PERMISSIONS).filter((perm) => perm !== PERMISSIONS.AUTH_PROVIDERS_MANAGE),
);

export const REGISTRY_AUTHOR_DEFAULT_PERMISSIONS: readonly string[] = Object.freeze([
  PERMISSIONS.REGISTRY_PUBLISH,
]);

export const ORG_MEMBER_DEFAULT_PERMISSIONS: readonly string[] = Object.freeze([
  PERMISSIONS.PROJECTS_READ,
  PERMISSIONS.ACCOUNT_READ,
  PERMISSIONS.ACCOUNT_WRITE,
  PERMISSIONS.ACTIVITY_READ,
  PERMISSIONS.ACTIVITY_SUBSCRIBE,
]);

export const GUEST_DEFAULT_PERMISSIONS: readonly string[] = Object.freeze([
  PERMISSIONS.ACCOUNT_READ,
  PERMISSIONS.ACCOUNT_WRITE,
]);

export const PROJECT_ADMIN_DEFAULT_PERMISSIONS: readonly string[] = Object.freeze([
  PERMISSIONS.PROJECT_MEMBERS_MANAGE,
  PERMISSIONS.PROJECT_AUTOMATIONS_MANAGE,
  PERMISSIONS.PROJECTS_READ,
  PERMISSIONS.PROJECTS_WRITE,
  PERMISSIONS.PLUGINS_READ,
  PERMISSIONS.PLUGINS_WRITE,
  PERMISSIONS.MARKETPLACE_READ,
  PERMISSIONS.WORKFLOWS_READ,
  PERMISSIONS.WORKFLOWS_WRITE,
  PERMISSIONS.ACTIVITY_READ,
  PERMISSIONS.ACTIVITY_PUBLISH,
  PERMISSIONS.ACTIVITY_UPDATE,
  PERMISSIONS.ACTIVITY_ANSWER,
  PERMISSIONS.ACTIVITY_CONTROL,
  PERMISSIONS.ACTIVITY_SUBSCRIBE,
  PERMISSIONS.ANALYTICS_READ,
  PERMISSIONS.AUDIT_READ,
  PERMISSIONS.LOGS_READ,
  PERMISSIONS.QUOTAS_READ,
  PERMISSIONS.QUOTAS_WRITE,
]);

export const DEVELOPER_DEFAULT_PERMISSIONS: readonly string[] = Object.freeze([
  PERMISSIONS.PROJECTS_READ,
  PERMISSIONS.PROJECTS_WRITE,
  PERMISSIONS.PLUGINS_READ,
  PERMISSIONS.WORKFLOWS_READ,
  PERMISSIONS.WORKFLOWS_WRITE,
  PERMISSIONS.ACTIVITY_READ,
  PERMISSIONS.ACTIVITY_PUBLISH,
  PERMISSIONS.ACTIVITY_UPDATE,
  PERMISSIONS.ACTIVITY_ANSWER,
  PERMISSIONS.ACTIVITY_SUBSCRIBE,
]);

export const VIEWER_DEFAULT_PERMISSIONS: readonly string[] = Object.freeze([
  PERMISSIONS.PROJECTS_READ,
  PERMISSIONS.PLUGINS_READ,
  PERMISSIONS.WORKFLOWS_READ,
  PERMISSIONS.ACTIVITY_READ,
  PERMISSIONS.ACTIVITY_SUBSCRIBE,
]);

export interface RoleRecord {
  roleId: string;
  tenantId: string;
  slug: string;
  title: string;
  description?: string;
  scope: RoleScope;
  permissions: string[];
  builtIn: boolean;
  immutablePermissions: boolean;
  revision: number;
  createdAt: number;
  updatedAt: number;
}

interface RoleDoc extends BaseDocument {
  roleId: string;
  tenantId: string;
  slug: string;
  title: string;
  description?: string;
  scope: RoleScope;
  permissions: string[];
  builtIn: boolean;
  immutablePermissions: boolean;
  revision: number;
}

interface BuiltInRoleSeed {
  readonly roleId: BuiltInRoleId;
  readonly slug: string;
  readonly title: string;
  readonly description: string;
  readonly scope: RoleScope;
  readonly permissions: readonly string[];
  readonly immutablePermissions: boolean;
}

const BUILTIN_ROLE_SEEDS: readonly BuiltInRoleSeed[] = Object.freeze([
  {
    roleId: BUILTIN_ROLE_IDS.SYSTEM_OWNER,
    slug: BUILTIN_ROLE_IDS.SYSTEM_OWNER,
    title: 'System Owner',
    description: 'Root owner of the tenant with full administrative and provider-trust authority.',
    scope: 'organization',
    permissions: [WILDCARD_PERMISSION],
    immutablePermissions: true,
  },
  {
    roleId: BUILTIN_ROLE_IDS.ORG_ADMIN,
    slug: BUILTIN_ROLE_IDS.ORG_ADMIN,
    title: 'Organization Administrator',
    description: 'Delegated organization and project administrator (excluding auth provider trust).',
    scope: 'organization',
    permissions: ORG_ADMIN_DEFAULT_PERMISSIONS,
    immutablePermissions: false,
  },
  {
    roleId: BUILTIN_ROLE_IDS.ORG_MEMBER,
    slug: BUILTIN_ROLE_IDS.ORG_MEMBER,
    title: 'Organization Member',
    description: 'Standard organization member eligible to inherit organization-visible projects.',
    scope: 'organization',
    permissions: ORG_MEMBER_DEFAULT_PERMISSIONS,
    immutablePermissions: false,
  },
  {
    roleId: BUILTIN_ROLE_IDS.GUEST,
    slug: BUILTIN_ROLE_IDS.GUEST,
    title: 'Guest',
    description: 'External collaborator with access only to explicitly granted projects.',
    scope: 'organization',
    permissions: GUEST_DEFAULT_PERMISSIONS,
    immutablePermissions: false,
  },
  {
    roleId: BUILTIN_ROLE_IDS.REGISTRY_AUTHOR,
    slug: BUILTIN_ROLE_IDS.REGISTRY_AUTHOR,
    title: 'Registry Author',
    description: 'External plugin or adapter publisher scoped strictly to registry publishing.',
    scope: 'organization',
    permissions: REGISTRY_AUTHOR_DEFAULT_PERMISSIONS,
    immutablePermissions: false,
  },
  {
    roleId: BUILTIN_ROLE_IDS.PROJECT_ADMIN,
    slug: BUILTIN_ROLE_IDS.PROJECT_ADMIN,
    title: 'Project Administrator',
    description: 'Full operational and membership management within a single project.',
    scope: 'project',
    permissions: PROJECT_ADMIN_DEFAULT_PERMISSIONS,
    immutablePermissions: false,
  },
  {
    roleId: BUILTIN_ROLE_IDS.DEVELOPER,
    slug: BUILTIN_ROLE_IDS.DEVELOPER,
    title: 'Developer',
    description: 'Standard project contributor for workflows, plugins, and activity.',
    scope: 'project',
    permissions: DEVELOPER_DEFAULT_PERMISSIONS,
    immutablePermissions: false,
  },
  {
    roleId: BUILTIN_ROLE_IDS.VIEWER,
    slug: BUILTIN_ROLE_IDS.VIEWER,
    title: 'Viewer',
    description: 'Read-only project observer.',
    scope: 'project',
    permissions: VIEWER_DEFAULT_PERMISSIONS,
    immutablePermissions: false,
  },
]);

const ROLE_SLUG_PATTERN = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const PLUGIN_PERMISSION_PATTERN = /^plugin:[^:\s]+:[a-z0-9][a-z0-9._-]*$/i;

export function isValidCustomRolePermissionId(permissionId: string): boolean {
  if (typeof permissionId !== 'string' || permissionId.trim() === '' || permissionId !== permissionId.trim()) {
    return false;
  }
  if (permissionId === WILDCARD_PERMISSION) {
    return false;
  }
  return isPlatformPermissionId(permissionId) || PLUGIN_PERMISSION_PATTERN.test(permissionId);
}

function normalizePermissions(permissions: readonly string[]): string[] {
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const perm of permissions) {
    if (!isValidCustomRolePermissionId(perm)) {
      throw new GatewayAuthError(
        'KB_RUNTIME_INPUT_INVALID',
        `Invalid or disallowed permission "${String(perm)}" in role definition.`,
        { details: { field: 'permissions' } },
      );
    }
    if (!seen.has(perm)) {
      seen.add(perm);
      deduped.push(perm);
    }
  }
  return deduped;
}

const docToRole = (doc: RoleDoc): RoleRecord => ({
  roleId: doc.roleId,
  tenantId: doc.tenantId,
  slug: doc.slug,
  title: doc.title,
  ...(doc.description !== undefined ? { description: doc.description } : {}),
  scope: doc.scope,
  permissions: [...doc.permissions],
  builtIn: doc.builtIn,
  immutablePermissions: doc.immutablePermissions,
  revision: doc.revision,
  createdAt: doc.createdAt,
  updatedAt: doc.updatedAt,
});

export interface CreateCustomRoleInput {
  readonly tenantId: string;
  readonly roleId?: string;
  readonly slug: string;
  readonly title: string;
  readonly description?: string;
  readonly scope: RoleScope;
  readonly permissions: readonly string[];
}

export interface UpdateRoleInput {
  readonly title?: string;
  readonly description?: string;
  readonly permissions?: readonly string[];
}

export interface RoleMutationOptions {
  readonly tx?: IDocumentTransaction;
  readonly bumpRevision?: boolean;
}

export interface RolesStoreOptions {
  readonly policyRevisions?: PolicyRevisionsStore;
}

function extractRoleReadTx(
  txOrOptions?: IDocumentTransaction | { readonly tx?: IDocumentTransaction },
): IDocumentTransaction | undefined {
  if (!txOrOptions) {
    return undefined;
  }
  return typeof (txOrOptions as IDocumentTransaction).find === 'function'
    ? (txOrOptions as IDocumentTransaction)
    : (txOrOptions as { readonly tx?: IDocumentTransaction }).tx;
}

export class RolesStore {
  private initialised: Promise<void> | null = null;
  private readonly policyRevisions?: PolicyRevisionsStore;

  constructor(
    private readonly docs: IDocumentDatabase,
    options: RolesStoreOptions = {},
  ) {
    this.policyRevisions = options.policyRevisions;
  }

  async ensureSchema(): Promise<void> {
    if (!this.initialised) {
      const pending = this.docs.ensureCollection(COLLECTION, {
        indexes: [
          { path: ['tenantId', 'roleId'], unique: true },
          { path: ['tenantId', 'slug'], unique: true },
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

  /**
   * Read-only check whether any persisted role document exists for `tenantId`
   * without seeding built-in roles.
   */
  async hasPersistedRoles(
    tenantId: string,
    tx?: IDocumentTransaction,
  ): Promise<boolean> {
    if (!tx) {
      await this.ensureSchema();
    }
    const store = this.target(tx);
    const found = await store.find<RoleDoc>(
      COLLECTION,
      { tenantId: { $eq: tenantId } },
      { limit: 1 },
    );
    return found.length > 0;
  }

  /**
   * Idempotently seed all 8 built-in roles for `tenantId`.
   */
  async ensureBuiltInRoles(tenantId: string, tx?: IDocumentTransaction): Promise<void> {
    if (!tx) {
      await this.ensureSchema();
    }
    const store = this.target(tx);
    const existing = await store.find<RoleDoc>(COLLECTION, {
      $and: [{ tenantId: { $eq: tenantId } }, { builtIn: { $eq: true } }],
    });
    const existingIds = new Set(existing.map((r) => r.roleId));

    for (const seed of BUILTIN_ROLE_SEEDS) {
      if (existingIds.has(seed.roleId)) {
        continue;
      }
      try {
        await store.insertOne<RoleDoc>(COLLECTION, {
          roleId: seed.roleId,
          tenantId,
          slug: seed.slug,
          title: seed.title,
          description: seed.description,
          scope: seed.scope,
          permissions: [...seed.permissions],
          builtIn: true,
          immutablePermissions: seed.immutablePermissions,
          revision: 1,
        });
      } catch (error) {
        if (!isUniqueIndexConflict(error)) {
          throw error;
        }
      }
    }
  }

  /**
   * Idempotently add newly introduced built-in read permissions (such as
   * `auth:providers:read`) to previously persisted built-in `org-admin` role
   * documents without touching custom roles (`S-507`, P1-09).
   * Returns `true` when at least one role document was updated.
   */
  async syncBuiltInRolePermissions(
    tenantId: string,
    tx?: IDocumentTransaction,
  ): Promise<boolean> {
    if (!tx) {
      await this.ensureSchema();
    }
    const store = this.target(tx);
    const [orgAdmin] = await store.find<RoleDoc>(
      COLLECTION,
      {
        $and: [
          { tenantId: { $eq: tenantId } },
          { roleId: { $eq: BUILTIN_ROLE_IDS.ORG_ADMIN } },
          { builtIn: { $eq: true } },
        ],
      },
      { limit: 1 },
    );
    if (!orgAdmin) {
      return false;
    }
    if (orgAdmin.permissions.includes(PERMISSIONS.AUTH_PROVIDERS_READ)) {
      return false;
    }
    const nextPermissions = [...new Set([...orgAdmin.permissions, PERMISSIONS.AUTH_PROVIDERS_READ])];
    await store.updateOne<RoleDoc>(
      COLLECTION,
      {
        $and: [
          { tenantId: { $eq: tenantId } },
          { roleId: { $eq: BUILTIN_ROLE_IDS.ORG_ADMIN } },
          { builtIn: { $eq: true } },
        ],
      },
      {
        $set: {
          permissions: nextPermissions,
          revision: orgAdmin.revision + 1,
        },
      },
    );
    return true;
  }

  async getRole(
    tenantId: string,
    roleIdOrSlug: string,
    txOrOptions?: IDocumentTransaction | { readonly tx?: IDocumentTransaction },
  ): Promise<RoleRecord | null> {
    const tx = extractRoleReadTx(txOrOptions);
    await this.ensureBuiltInRoles(tenantId, tx);
    const store = this.target(tx);
    const [byId] = await store.find<RoleDoc>(
      COLLECTION,
      {
        $and: [
          { tenantId: { $eq: tenantId } },
          {
            $or: [
              { roleId: { $eq: roleIdOrSlug } },
              { slug: { $eq: roleIdOrSlug } },
            ],
          },
        ],
      },
      { limit: 1 },
    );
    return byId ? docToRole(byId) : null;
  }

  async listRoles(
    tenantId: string,
    options: { scope?: RoleScope; tx?: IDocumentTransaction } = {},
  ): Promise<RoleRecord[]> {
    await this.ensureBuiltInRoles(tenantId, options.tx);
    const store = this.target(options.tx);
    const docs = await store.find<RoleDoc>(
      COLLECTION,
      options.scope
        ? { $and: [{ tenantId: { $eq: tenantId } }, { scope: { $eq: options.scope } }] }
        : { tenantId: { $eq: tenantId } },
      { sort: { roleId: 1 } },
    );
    return docs.map(docToRole);
  }

  async createRole(
    input: CreateCustomRoleInput,
    options: RoleMutationOptions = {},
  ): Promise<RoleRecord> {
    await this.ensureBuiltInRoles(input.tenantId, options.tx);
    const slug = input.slug.trim().toLowerCase();
    if (!ROLE_SLUG_PATTERN.test(slug) || slug.startsWith('system:')) {
      throw new GatewayAuthError(
        'KB_RUNTIME_INPUT_INVALID',
        `Invalid custom role slug "${input.slug}".`,
        { details: { field: 'slug' } },
      );
    }
    const roleId = (input.roleId ?? slug).trim();
    if (!roleId || roleId.startsWith('system:')) {
      throw new GatewayAuthError(
        'KB_RUNTIME_INPUT_INVALID',
        `Invalid custom roleId "${roleId}".`,
        { details: { field: 'roleId' } },
      );
    }
    const title = input.title.trim();
    if (!title) {
      throw new GatewayAuthError(
        'KB_RUNTIME_INPUT_INVALID',
        'Role title must be non-empty.',
        { details: { field: 'title' } },
      );
    }
    const permissions = normalizePermissions(input.permissions);
    const store = this.target(options.tx);

    let inserted: RoleDoc;
    try {
      inserted = await store.insertOne<RoleDoc>(COLLECTION, {
        roleId,
        tenantId: input.tenantId,
        slug,
        title,
        ...(input.description !== undefined ? { description: input.description } : {}),
        scope: input.scope,
        permissions,
        builtIn: false,
        immutablePermissions: false,
        revision: 1,
      });
    } catch (error) {
      if (isUniqueIndexConflict(error)) {
        throw new GatewayAuthError(
          'KB_RUNTIME_INPUT_INVALID',
          `Role "${slug}" already exists in tenant "${input.tenantId}".`,
          { details: { field: 'slug' }, cause: error },
        );
      }
      throw error;
    }

    if (options.bumpRevision !== false && this.policyRevisions) {
      await this.policyRevisions.bumpRevision(input.tenantId, {
        tx: options.tx,
        deferPublish: Boolean(options.tx),
      });
    }
    return docToRole(inserted);
  }

  async updateRole(
    tenantId: string,
    roleId: string,
    patch: UpdateRoleInput,
    options: RoleMutationOptions = {},
  ): Promise<RoleRecord> {
    const existing = await this.getRole(tenantId, roleId, options.tx);
    if (!existing) {
      throw new GatewayAuthError(
        'KB_RUNTIME_INPUT_INVALID',
        `Role "${roleId}" not found in tenant "${tenantId}".`,
        { details: { field: 'roleId' } },
      );
    }
    if (existing.roleId === BUILTIN_ROLE_IDS.SYSTEM_OWNER || existing.immutablePermissions) {
      throw new GatewayAuthError(
        'KB_AUTH_OWNER_PROTECTED',
        `Role "${existing.roleId}" has immutable permissions and cannot be modified.`,
      );
    }

    const nextTitle = patch.title !== undefined ? patch.title.trim() : existing.title;
    if (!nextTitle) {
      throw new GatewayAuthError(
        'KB_RUNTIME_INPUT_INVALID',
        'Role title must be non-empty.',
        { details: { field: 'title' } },
      );
    }

    const setFields: Partial<RoleDoc> = {
      title: nextTitle,
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.permissions !== undefined
        ? { permissions: normalizePermissions(patch.permissions) }
        : {}),
    };

    const store = this.target(options.tx);
    const updated = await store.updateOne<RoleDoc>(
      COLLECTION,
      { $and: [{ tenantId: { $eq: tenantId } }, { roleId: { $eq: existing.roleId } }] },
      {
        $set: setFields,
        $inc: { revision: 1 },
      },
    );
    if (!updated) {
      throw new Error(`roles-store: updateOne missed role "${existing.roleId}"`);
    }

    if (options.bumpRevision !== false && this.policyRevisions) {
      await this.policyRevisions.bumpRevision(tenantId, {
        tx: options.tx,
        deferPublish: Boolean(options.tx),
      });
    }
    return docToRole(updated);
  }

  async deleteRole(
    tenantId: string,
    roleId: string,
    options: RoleMutationOptions = {},
  ): Promise<boolean> {
    const existing = await this.getRole(tenantId, roleId, options.tx);
    if (!existing) {
      return false;
    }
    if (existing.roleId === BUILTIN_ROLE_IDS.SYSTEM_OWNER) {
      throw new GatewayAuthError(
        'KB_AUTH_OWNER_PROTECTED',
        'Built-in system:owner role cannot be deleted.',
      );
    }
    if (existing.builtIn) {
      throw new GatewayAuthError(
        'KB_RUNTIME_INPUT_INVALID',
        `Built-in role "${existing.roleId}" cannot be deleted.`,
        { details: { field: 'roleId' } },
      );
    }

    const store = this.target(options.tx);
    const deleted = await store.deleteMany<RoleDoc>(COLLECTION, {
      $and: [{ tenantId: { $eq: tenantId } }, { roleId: { $eq: existing.roleId } }],
    });
    if (deleted > 0 && options.bumpRevision !== false && this.policyRevisions) {
      await this.policyRevisions.bumpRevision(tenantId, {
        tx: options.tx,
        deferPublish: Boolean(options.tx),
      });
    }
    return deleted > 0;
  }

  /**
   * Append permissions to a non-immutable built-in role without touching custom
   * roles or `system:owner`. Used by `RbacPluginCatalogStore` for one-time
   * initial grant seeding and by idempotent RBAC startup migrations.
   */
  async addPermissionsToRoleIfMissing(
    tenantId: string,
    roleId: BuiltInRoleId,
    permissionsToAdd: readonly string[],
    tx?: IDocumentTransaction,
  ): Promise<boolean> {
    if (permissionsToAdd.length === 0 || roleId === BUILTIN_ROLE_IDS.SYSTEM_OWNER) {
      return false;
    }
    const existing = await this.getRole(tenantId, roleId, tx);
    if (!existing || !existing.builtIn || existing.immutablePermissions) {
      return false;
    }
    const set = new Set(existing.permissions);
    let changed = false;
    for (const perm of permissionsToAdd) {
      if (!set.has(perm)) {
        set.add(perm);
        changed = true;
      }
    }
    if (!changed) {
      return false;
    }
    const store = this.target(tx);
    await store.updateOne<RoleDoc>(
      COLLECTION,
      { $and: [{ tenantId: { $eq: tenantId } }, { roleId: { $eq: roleId } }] },
      {
        $set: { permissions: [...set] },
        $inc: { revision: 1 },
      },
    );
    return true;
  }
}
