/**
 * @module @kb-labs/gateway-auth/rbac-plugin-catalog-store
 *
 * Installed plugin RBAC catalog & one-time default grant seeder
 * (`rbac_plugin_catalog`, ADR-0063 §5.1–§5.2, `S-402.1`, `S-403.1`, `S-403.8`).
 *
 * Invariants:
 * - Every installed plugin `<pluginId>` automatically gets Tier-1 binary
 *   perimeter permission `plugin:<pluginId>:access` (`defaultGrant: 'developer'`).
 * - Declared `ManifestV3.rbac.permissions` register `plugin:<pluginId>:<slug>`
 *   (rejecting reserved platform permissions like `users:write`, `access`, `*`,
 *   or foreign plugin prefixes `plugin:<other>:*` with `KB_RUNTIME_INPUT_INVALID`).
 * - Initial `defaultGrant` is applied to built-in roles **ONLY ONCE** when
 *   `defaultGrantApplied === false`, then persisted as `defaultGrantApplied = true`
 *   so subsequent plugin upgrades never restore revoked permissions (`S-403.8`).
 */

import {
  PERMISSIONS,
  WILDCARD_PERMISSION,
  isPlatformPermissionId,
  pluginAccessPermissionId,
  pluginCapabilityPermissionId,
  type Permission,
} from '@kb-labs/core-contracts';
import type {
  BaseDocument,
  IDocumentDatabase,
  IDocumentTransaction,
} from '@kb-labs/core-platform/adapters';
import type { PolicyRevisionsStore } from './policy-revisions-store.js';
import { GatewayAuthError } from './rbac-errors.js';
import { BUILTIN_ROLE_IDS, type BuiltInRoleId, type RolesStore } from './roles-store.js';
import { runInDocumentTransaction, type DocumentWriteTarget } from './tx-runner.js';

const COLLECTION = 'rbac_plugin_catalog';

export type PluginDefaultGrantTier = 'admin' | 'developer' | 'member' | 'none';

export interface PluginDeclaredCapabilityInput {
  readonly id: string;
  readonly title: string;
  readonly description?: string;
  readonly defaultGrant?: PluginDefaultGrantTier;
}

export interface InstalledPluginCatalogInput {
  readonly pluginId: string;
  readonly title?: string;
  readonly version?: string;
  readonly rbacPermissions?: readonly PluginDeclaredCapabilityInput[];
}

export interface RbacPluginCatalogEntry {
  tenantId: string;
  permissionId: string;
  pluginId: string;
  slug: string;
  kind: 'plugin-access' | 'plugin-capability';
  title: string;
  description?: string;
  pluginVersion?: string;
  defaultGrant: PluginDefaultGrantTier;
  defaultGrantApplied: boolean;
  installed: boolean;
  revision: number;
  updatedAt: number;
}

interface RbacPluginCatalogDoc extends BaseDocument {
  tenantId: string;
  permissionId: string;
  pluginId: string;
  slug: string;
  kind: 'plugin-access' | 'plugin-capability';
  title: string;
  description?: string;
  pluginVersion?: string;
  defaultGrant: PluginDefaultGrantTier;
  defaultGrantApplied: boolean;
  installed: boolean;
  revision: number;
  recordedUpdatedAt: number;
}

export interface PlatformCatalogPermissionDescriptor {
  readonly id: Permission;
  readonly scope: 'organization' | 'project' | 'self';
}

export interface RbacPluginCatalogDescriptor {
  readonly pluginId: string;
  readonly version?: string;
  readonly accessPermission: {
    readonly id: string;
    readonly title: string;
    readonly defaultGrant: PluginDefaultGrantTier;
    readonly defaultGrantApplied: boolean;
  };
  readonly capabilities: ReadonlyArray<{
    readonly id: string;
    readonly slug: string;
    readonly title: string;
    readonly description?: string;
    readonly defaultGrant: PluginDefaultGrantTier;
    readonly defaultGrantApplied: boolean;
  }>;
}

export interface RbacPermissionCatalog {
  readonly tenantId: string;
  readonly catalogRevision: number;
  readonly platformPermissions: readonly PlatformCatalogPermissionDescriptor[];
  readonly plugins: readonly RbacPluginCatalogDescriptor[];
  readonly allPermissionIds: readonly string[];
  readonly projectScopedPermissionIds: readonly string[];
}

export const ORG_ONLY_PLATFORM_PERMISSIONS: ReadonlySet<string> = new Set<string>([
  PERMISSIONS.USERS_READ,
  PERMISSIONS.USERS_WRITE,
  PERMISSIONS.INVITES_READ,
  PERMISSIONS.INVITES_WRITE,
  PERMISSIONS.MACHINE_REGISTER,
  PERMISSIONS.PLATFORM_SETTINGS_READ,
  PERMISSIONS.PLATFORM_SETTINGS_WRITE,
  PERMISSIONS.PLATFORM_UPDATES_MANAGE,
  PERMISSIONS.IAM_ROLES_MANAGE,
  PERMISSIONS.IAM_USERS_MANAGE,
  PERMISSIONS.IAM_IDP_MAPPINGS_MANAGE,
  PERMISSIONS.AUTH_PROVIDERS_READ,
  PERMISSIONS.AUTH_PROVIDERS_MANAGE,
  PERMISSIONS.REGISTRY_ADMIN,
  PERMISSIONS.MARKETPLACE_TRUST,
]);

const SELF_PLATFORM_PERMISSIONS: ReadonlySet<string> = new Set<string>([
  PERMISSIONS.ACCOUNT_READ,
  PERMISSIONS.ACCOUNT_WRITE,
]);

const PLATFORM_CATALOG_DESCRIPTORS: readonly PlatformCatalogPermissionDescriptor[] = Object.freeze(
  Object.values(PERMISSIONS).map((id) => ({
    id,
    scope: ORG_ONLY_PLATFORM_PERMISSIONS.has(id)
      ? ('organization' as const)
      : SELF_PLATFORM_PERMISSIONS.has(id)
        ? ('self' as const)
        : ('project' as const),
  })),
);

function targetBuiltInRolesForDefaultGrant(tier: PluginDefaultGrantTier): readonly BuiltInRoleId[] {
  switch (tier) {
    case 'developer':
      return [
        BUILTIN_ROLE_IDS.PROJECT_ADMIN,
        BUILTIN_ROLE_IDS.DEVELOPER,
        BUILTIN_ROLE_IDS.ORG_ADMIN,
      ];
    case 'admin':
      return [BUILTIN_ROLE_IDS.PROJECT_ADMIN, BUILTIN_ROLE_IDS.ORG_ADMIN];
    case 'member':
      return [
        BUILTIN_ROLE_IDS.PROJECT_ADMIN,
        BUILTIN_ROLE_IDS.DEVELOPER,
        BUILTIN_ROLE_IDS.VIEWER,
        BUILTIN_ROLE_IDS.ORG_ADMIN,
      ];
    case 'none':
      return [];
  }
}

function normalizeDeclaredCapability(
  pluginId: string,
  cap: PluginDeclaredCapabilityInput,
): { slug: string; permissionId: string } {
  const rawId = cap.id;
  if (
    typeof rawId !== 'string' ||
    rawId.trim() === '' ||
    rawId !== rawId.trim() ||
    rawId === WILDCARD_PERMISSION
  ) {
    throw new GatewayAuthError(
      'KB_RUNTIME_INPUT_INVALID',
      `Invalid capability id "${String(rawId)}" in plugin "${pluginId}".`,
      { details: { field: 'rbacPermissions.id' } },
    );
  }

  if (isPlatformPermissionId(rawId)) {
    throw new GatewayAuthError(
      'KB_RUNTIME_INPUT_INVALID',
      `Plugin "${pluginId}" cannot register reserved platform permission "${rawId}".`,
      { details: { field: 'rbacPermissions.id' } },
    );
  }

  let slug = rawId;
  if (rawId.startsWith('plugin:')) {
    const prefix = `plugin:${pluginId}:`;
    if (!rawId.startsWith(prefix)) {
      throw new GatewayAuthError(
        'KB_RUNTIME_INPUT_INVALID',
        `Plugin "${pluginId}" cannot register foreign plugin permission "${rawId}".`,
        { details: { field: 'rbacPermissions.id' } },
      );
    }
    slug = rawId.slice(prefix.length);
  } else if (rawId.includes(':')) {
    throw new GatewayAuthError(
      'KB_RUNTIME_INPUT_INVALID',
      `Plugin "${pluginId}" cannot register colon-qualified namespace "${rawId}".`,
      { details: { field: 'rbacPermissions.id' } },
    );
  }

  if (slug.toLowerCase() === 'access') {
    throw new GatewayAuthError(
      'KB_RUNTIME_INPUT_INVALID',
      `Capability slug "access" is reserved by the platform for plugin "${pluginId}".`,
      { details: { field: 'rbacPermissions.id' } },
    );
  }

  try {
    const permissionId = pluginCapabilityPermissionId(pluginId, slug);
    return { slug, permissionId };
  } catch (error) {
    throw new GatewayAuthError(
      'KB_RUNTIME_INPUT_INVALID',
      error instanceof Error ? error.message : `Invalid capability slug "${slug}".`,
      { details: { field: 'rbacPermissions.id' }, cause: error },
    );
  }
}

const docToEntry = (doc: RbacPluginCatalogDoc): RbacPluginCatalogEntry => ({
  tenantId: doc.tenantId,
  permissionId: doc.permissionId,
  pluginId: doc.pluginId,
  slug: doc.slug,
  kind: doc.kind,
  title: doc.title,
  ...(doc.description !== undefined ? { description: doc.description } : {}),
  ...(doc.pluginVersion !== undefined ? { pluginVersion: doc.pluginVersion } : {}),
  defaultGrant: doc.defaultGrant,
  defaultGrantApplied: doc.defaultGrantApplied,
  installed: doc.installed,
  revision: doc.revision,
  updatedAt: doc.recordedUpdatedAt,
});

export interface RbacPluginCatalogStoreOptions {
  readonly roles: RolesStore;
  readonly policyRevisions?: PolicyRevisionsStore;
  readonly now?: () => number;
}

export class RbacPluginCatalogStore {
  private initialised: Promise<void> | null = null;
  private readonly roles: RolesStore;
  private readonly policyRevisions?: PolicyRevisionsStore;
  private readonly now: () => number;

  constructor(
    private readonly docs: IDocumentDatabase,
    options: RbacPluginCatalogStoreOptions,
  ) {
    this.roles = options.roles;
    this.policyRevisions = options.policyRevisions;
    this.now = options.now ?? Date.now;
  }

  async ensureSchema(): Promise<void> {
    if (!this.initialised) {
      const pending = this.docs.ensureCollection(COLLECTION, {
        indexes: [
          { path: ['tenantId', 'permissionId'], unique: true },
          { path: ['tenantId', 'pluginId'] },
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
   * Synchronize installed plugin manifests into `rbac_plugin_catalog`, applying
   * initial `defaultGrant` to built-in roles ONLY ONCE per permission (`S-403.8`).
   */
  async syncInstalledPlugins(
    tenantId: string,
    plugins: readonly InstalledPluginCatalogInput[],
  ): Promise<RbacPermissionCatalog> {
    // Validate every manifest entry upfront before mutating state (`S-403.1`).
    interface ValidatedDesiredRow {
      permissionId: string;
      pluginId: string;
      slug: string;
      kind: 'plugin-access' | 'plugin-capability';
      title: string;
      description?: string;
      pluginVersion?: string;
      defaultGrant: PluginDefaultGrantTier;
    }

    const desiredRows: ValidatedDesiredRow[] = [];
    const seenPermissionIds = new Set<string>();
    const seenPluginIds = new Set<string>();

    for (const plugin of plugins) {
      let accessId: string;
      try {
        accessId = pluginAccessPermissionId(plugin.pluginId);
      } catch (error) {
        throw new GatewayAuthError(
          'KB_RUNTIME_INPUT_INVALID',
          error instanceof Error ? error.message : `Invalid pluginId "${String(plugin.pluginId)}".`,
          { details: { field: 'pluginId' }, cause: error },
        );
      }
      if (plugin.pluginId.includes(':')) {
        throw new GatewayAuthError(
          'KB_RUNTIME_INPUT_INVALID',
          `Plugin ID "${plugin.pluginId}" must not contain ":".`,
          { details: { field: 'pluginId' } },
        );
      }
      if (seenPluginIds.has(plugin.pluginId)) {
        throw new GatewayAuthError(
          'KB_RUNTIME_INPUT_INVALID',
          `Duplicate plugin "${plugin.pluginId}" in catalog sync payload.`,
          { details: { field: 'pluginId' } },
        );
      }
      seenPluginIds.add(plugin.pluginId);
      seenPermissionIds.add(accessId);

      desiredRows.push({
        permissionId: accessId,
        pluginId: plugin.pluginId,
        slug: 'access',
        kind: 'plugin-access',
        title: plugin.title ? `${plugin.title} (Enabled / Hidden)` : `${plugin.pluginId} Access`,
        pluginVersion: plugin.version,
        defaultGrant: 'developer',
      });

      for (const cap of plugin.rbacPermissions ?? []) {
        const { slug, permissionId } = normalizeDeclaredCapability(plugin.pluginId, cap);
        if (seenPermissionIds.has(permissionId)) {
          throw new GatewayAuthError(
            'KB_RUNTIME_INPUT_INVALID',
            `Duplicate capability "${permissionId}" declared by plugin "${plugin.pluginId}".`,
            { details: { field: 'rbacPermissions.id' } },
          );
        }
        seenPermissionIds.add(permissionId);
        desiredRows.push({
          permissionId,
          pluginId: plugin.pluginId,
          slug,
          kind: 'plugin-capability',
          title: cap.title.trim() || slug,
          ...(cap.description !== undefined ? { description: cap.description } : {}),
          ...(plugin.version !== undefined ? { pluginVersion: plugin.version } : {}),
          defaultGrant: cap.defaultGrant ?? 'none',
        });
      }
    }

    const ensureSchemas: Array<() => Promise<void>> = [
      () => this.ensureSchema(),
      () => this.roles.ensureSchema(),
    ];
    if (this.policyRevisions) {
      ensureSchemas.push(() => this.policyRevisions!.ensureSchema());
    }

    let bumpedRevision: number | null = null;

    await runInDocumentTransaction(this.docs, ensureSchemas, async (tx) => {
      await this.roles.ensureBuiltInRoles(tenantId, tx);
      const existingDocs = await tx.find<RbacPluginCatalogDoc>(COLLECTION, {
        tenantId: { $eq: tenantId },
      });
      const existingByPerm = new Map(existingDocs.map((d) => [d.permissionId, d]));
      const ts = this.now();
      let policyChanged = false;

      for (const row of desiredRows) {
        const existing = existingByPerm.get(row.permissionId);
        const alreadyGranted = existing?.defaultGrantApplied === true;

        if (!alreadyGranted) {
          const targetRoles = targetBuiltInRolesForDefaultGrant(row.defaultGrant);
          for (const builtInRoleId of targetRoles) {
            const added = await this.roles.addPermissionsToRoleIfMissing(
              tenantId,
              builtInRoleId,
              [row.permissionId],
              tx,
            );
            if (added) {
              policyChanged = true;
            }
          }
        }

        if (!existing) {
          await tx.insertOne<RbacPluginCatalogDoc>(COLLECTION, {
            tenantId,
            permissionId: row.permissionId,
            pluginId: row.pluginId,
            slug: row.slug,
            kind: row.kind,
            title: row.title,
            ...(row.description !== undefined ? { description: row.description } : {}),
            ...(row.pluginVersion !== undefined ? { pluginVersion: row.pluginVersion } : {}),
            defaultGrant: row.defaultGrant,
            defaultGrantApplied: true,
            installed: true,
            revision: 1,
            recordedUpdatedAt: ts,
          });
          policyChanged = true;
        } else {
          const metadataChanged =
            !existing.installed ||
            !existing.defaultGrantApplied ||
            existing.title !== row.title ||
            existing.description !== row.description ||
            existing.pluginVersion !== row.pluginVersion ||
            existing.defaultGrant !== row.defaultGrant;
          if (metadataChanged) {
            await tx.updateOne<RbacPluginCatalogDoc>(
              COLLECTION,
              {
                $and: [
                  { tenantId: { $eq: tenantId } },
                  { permissionId: { $eq: row.permissionId } },
                ],
              },
              {
                $set: {
                  title: row.title,
                  ...(row.description !== undefined ? { description: row.description } : {}),
                  ...(row.pluginVersion !== undefined ? { pluginVersion: row.pluginVersion } : {}),
                  defaultGrant: row.defaultGrant,
                  // Once true, defaultGrantApplied NEVER reverts to false (`S-403.8`).
                  defaultGrantApplied: true,
                  installed: true,
                  recordedUpdatedAt: ts,
                },
                $inc: { revision: 1 },
              },
            );
          }
        }
      }

      // Mark previously installed permissions that are no longer in the sync list
      // as `installed: false` while preserving `defaultGrantApplied: true` (`S-403.8`)!
      for (const existing of existingDocs) {
        if (existing.installed && !seenPermissionIds.has(existing.permissionId)) {
          await tx.updateOne<RbacPluginCatalogDoc>(
            COLLECTION,
            {
              $and: [
                { tenantId: { $eq: tenantId } },
                { permissionId: { $eq: existing.permissionId } },
              ],
            },
            {
              $set: { installed: false, recordedUpdatedAt: ts },
              $inc: { revision: 1 },
            },
          );
          policyChanged = true;
        }
      }

      if (policyChanged && this.policyRevisions) {
        bumpedRevision = await this.policyRevisions.bumpRevision(tenantId, {
          tx,
          deferPublish: true,
        });
      }
    });

    if (bumpedRevision !== null && this.policyRevisions) {
      await this.policyRevisions.publishRevisionUpdate(tenantId, bumpedRevision);
    }

    return this.getCatalog(tenantId);
  }

  async listEntries(
    tenantId: string,
    options: { includeUninstalled?: boolean; tx?: IDocumentTransaction } = {},
  ): Promise<RbacPluginCatalogEntry[]> {
    if (!options.tx) {
      await this.ensureSchema();
    }
    const store = this.target(options.tx);
    const docs = await store.find<RbacPluginCatalogDoc>(
      COLLECTION,
      options.includeUninstalled
        ? { tenantId: { $eq: tenantId } }
        : { $and: [{ tenantId: { $eq: tenantId } }, { installed: { $eq: true } }] },
      { sort: { permissionId: 1 } },
    );
    return docs.map(docToEntry);
  }

  async getCatalog(tenantId: string, tx?: IDocumentTransaction): Promise<RbacPermissionCatalog> {
    const entries = await this.listEntries(tenantId, { tx });
    let catalogRevision = 0;
    const byPlugin = new Map<
      string,
      {
        version?: string;
        access?: RbacPluginCatalogEntry;
        capabilities: RbacPluginCatalogEntry[];
      }
    >();

    for (const entry of entries) {
      catalogRevision += entry.revision;
      let group = byPlugin.get(entry.pluginId);
      if (!group) {
        group = { version: entry.pluginVersion, capabilities: [] };
        byPlugin.set(entry.pluginId, group);
      }
      if (entry.pluginVersion !== undefined) {
        group.version = entry.pluginVersion;
      }
      if (entry.kind === 'plugin-access') {
        group.access = entry;
      } else {
        group.capabilities.push(entry);
      }
    }

    const plugins: RbacPluginCatalogDescriptor[] = [];
    for (const [pluginId, group] of [...byPlugin.entries()].sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      const accessEntry = group.access;
      const accessId = accessEntry?.permissionId ?? pluginAccessPermissionId(pluginId);
      plugins.push({
        pluginId,
        ...(group.version !== undefined ? { version: group.version } : {}),
        accessPermission: {
          id: accessId,
          title: accessEntry?.title ?? `${pluginId} Access`,
          defaultGrant: accessEntry?.defaultGrant ?? 'developer',
          defaultGrantApplied: accessEntry?.defaultGrantApplied ?? true,
        },
        capabilities: group.capabilities
          .sort((a, b) => a.slug.localeCompare(b.slug))
          .map((c) => ({
            id: c.permissionId,
            slug: c.slug,
            title: c.title,
            ...(c.description !== undefined ? { description: c.description } : {}),
            defaultGrant: c.defaultGrant,
            defaultGrantApplied: c.defaultGrantApplied,
          })),
      });
    }

    const pluginPermIds = entries.map((e) => e.permissionId);
    const allPermissionIds = [...Object.values(PERMISSIONS), ...pluginPermIds];
    const projectScopedPermissionIds = [
      ...Object.values(PERMISSIONS).filter((p) => !ORG_ONLY_PLATFORM_PERMISSIONS.has(p)),
      ...pluginPermIds,
    ];

    return {
      tenantId,
      catalogRevision,
      platformPermissions: PLATFORM_CATALOG_DESCRIPTORS,
      plugins,
      allPermissionIds,
      projectScopedPermissionIds,
    };
  }
}
