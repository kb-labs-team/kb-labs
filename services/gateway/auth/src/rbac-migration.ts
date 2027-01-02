/**
 * @module @kb-labs/gateway-auth/rbac-migration
 *
 * Safe idempotent startup migration from pre-ADR-0063 `memberships` & `credentials`
 * (`ADR-0063` §6, `S-400.16`).
 *
 * Strict Non-Guessing `Owner` Promotion Rule:
 * Promotes ONLY a uniquely identified active `bootstrapManaged: true` administrator
 * or the SOLE eligible active `tenant-admin` in the tenant to `isOwner = true`
 * (`system:owner`). Refuses timestamp-based `Owner` guessing when multiple active
 * `tenant-admin`s lack unique bootstrap provenance or when a bootstrap admin is
 * disabled — preserving existing admins as `org-admin` and recording a prominent
 * security audit diagnostic requiring offline `--select-owner <userId>`.
 */

import { PERMISSIONS } from '@kb-labs/core-contracts';
import type { BaseDocument, IDocumentDatabase, IDocumentTransaction } from '@kb-labs/core-platform/adapters';
import type { AuthProviderInstancesStore } from './auth-provider-instances-store.js';
import type { CredentialsStore } from './credentials-store.js';
import type { MembershipsStore } from './memberships-store.js';
import type { PolicyRevisionsStore } from './policy-revisions-store.js';
import { GatewayAuthError } from './rbac-errors.js';
import type { RoleBindingsStore } from './role-bindings-store.js';
import { BUILTIN_ROLE_IDS, type RolesStore } from './roles-store.js';
import type { SecurityAuditStore } from './security-audit-store.js';
import { runInDocumentTransaction } from './tx-runner.js';
import type { UserIdentitiesStore } from './user-identities-store.js';
import type { UsersStore } from './users-store.js';

export type TenantRevisionState =
  | 'fresh'
  | 'pre-adr'
  | 'initialized'
  | 'initialized-missing-revision';

interface TenantScopedDoc extends BaseDocument {
  tenantId: string;
}

function isMissingCollectionError(error: unknown): boolean {
  return error instanceof Error && /no such table/i.test(error.message);
}

async function hasTenantDoc(
  tx: IDocumentTransaction,
  collection: string,
  tenantId: string,
): Promise<boolean> {
  try {
    return (
      (await tx.find<TenantScopedDoc>(collection, { tenantId: { $eq: tenantId } }, { limit: 1 }))
        .length > 0
    );
  } catch (error) {
    if (isMissingCollectionError(error)) {
      return false;
    }
    throw error;
  }
}

/**
 * 3-state tenant classification run inside a single transaction BEFORE
 * `ensureBuiltInRoles` writes any role rows (`S-507.9`, v7 P1-1).
 */
export async function classifyTenantRevisionState(
  tx: IDocumentTransaction,
  tenantId: string,
  policyRevisions: Pick<PolicyRevisionsStore, 'getAuthoritativeRevision'>,
): Promise<TenantRevisionState> {
  const rev = await policyRevisions.getAuthoritativeRevision(tenantId, tx);
  if (rev !== null) {
    return 'initialized';
  }
  const hasRoles = await hasTenantDoc(tx, 'roles', tenantId);
  const hasInstances = await hasTenantDoc(tx, 'auth_provider_instances', tenantId);
  const hasConfigs = await hasTenantDoc(tx, 'auth_provider_configs', tenantId);

  if (hasRoles || hasInstances || hasConfigs) {
    return 'initialized-missing-revision';
  }

  const hasUsers = await hasTenantDoc(tx, 'users', tenantId);
  const hasMemberships = await hasTenantDoc(tx, 'memberships', tenantId);

  return hasUsers || hasMemberships ? 'pre-adr' : 'fresh';
}

export type TenantMigrationOutcomeStatus =
  | 'already-owned'
  | 'owner-promoted'
  | 'owner-ambiguous';

export type OwnerAmbiguityReason =
  | 'multiple-active-admins-without-unique-bootstrap'
  | 'bootstrap-admin-inactive'
  | 'no-active-admin';

export interface TenantRbacMigrationResult {
  readonly tenantId: string;
  readonly status: TenantMigrationOutcomeStatus;
  readonly ownerUserId?: string;
  readonly ambiguityReason?: OwnerAmbiguityReason;
  readonly candidateAdminUserIds: readonly string[];
  readonly migratedMembersCount: number;
  readonly backfilledIdentitiesCount: number;
}

export const RBAC_MIGRATION_STATE_COLLECTION = 'rbac_migration_state' as const;

export interface RbacMigrationStateDoc extends BaseDocument {
  tenantId: string;
  status: 'owner-ambiguous' | 'resolved';
  ambiguityReason?: OwnerAmbiguityReason;
  candidateAdminUserIds: string[];
  recordedAt: number;
  resolvedAt?: number;
  resolvedOwnerUserId?: string;
}

export async function ensureRbacMigrationStateSchema(docs: IDocumentDatabase): Promise<void> {
  await docs.ensureCollection(RBAC_MIGRATION_STATE_COLLECTION, {
    indexes: [{ path: 'tenantId', unique: true }],
  });
}

export interface RbacStartupMigrationOptions {
  readonly docs: IDocumentDatabase;
  readonly users: UsersStore;
  readonly credentials?: CredentialsStore;
  readonly memberships: MembershipsStore;
  readonly roles: RolesStore;
  readonly roleBindings: RoleBindingsStore;
  readonly policyRevisions: PolicyRevisionsStore;
  readonly authProviderInstances?: AuthProviderInstancesStore;
  readonly userIdentities?: UserIdentitiesStore;
  readonly audit?: SecurityAuditStore;
  readonly tenantIds?: readonly string[];
  /**
   * When true for a tenant, skip Owner promotion and sticky ambiguity persistence
   * because first-install bootstrap (password or passwordless `ownerIdentity`) did
   * not complete cleanly (`S-507`, `S-222.5`, `S-222.8`).
   */
  readonly skipOwnerPromotionTenants?: ReadonlySet<string>;
  readonly now?: () => number;
}

const ADR_0075_QUOTA_PERMISSIONS: readonly string[] = Object.freeze([
  PERMISSIONS.QUOTAS_READ,
  PERMISSIONS.QUOTAS_WRITE,
]);

export interface RbacStartupMigrationReport {
  readonly tenants: readonly TenantRbacMigrationResult[];
}

export async function runRbacStartupMigration(
  opts: RbacStartupMigrationOptions,
): Promise<RbacStartupMigrationReport> {
  if (opts.tenantIds?.includes('local')) {
    throw new Error('Tenant "local" is reserved for local mode and cannot run secured RBAC migration.');
  }
  const discoveredTenants = new Set<string>(opts.tenantIds ?? []);
  for (const tid of await opts.users.listTenantIds()) {
    if (tid === 'local') {
      continue;
    }
    discoveredTenants.add(tid);
  }

  const nowFn = opts.now ?? Date.now;
  const ensureSchemas: Array<() => Promise<void>> = [
    () => opts.users.ensureSchema(),
    () => opts.memberships.ensureSchema(),
    () => opts.roles.ensureSchema(),
    () => opts.roleBindings.ensureSchema(),
    () => opts.policyRevisions.ensureSchema(),
    () => ensureRbacMigrationStateSchema(opts.docs),
    () => opts.docs.ensureCollection('auth_provider_configs', { indexes: [{ path: 'tenantId' }] }),
  ];
  if (opts.authProviderInstances) {
    ensureSchemas.push(() => opts.authProviderInstances!.ensureSchema());
  } else {
    ensureSchemas.push(() =>
      opts.docs.ensureCollection('auth_provider_instances', { indexes: [{ path: 'tenantId' }] }),
    );
  }
  if (opts.userIdentities) {
    ensureSchemas.push(() => opts.userIdentities!.ensureSchema());
  }
  if (opts.audit) {
    ensureSchemas.push(() => opts.audit!.ensureSchema());
  }

  const results: TenantRbacMigrationResult[] = [];

  for (const tenantId of [...discoveredTenants].sort()) {
    const legacyMemberships = await opts.memberships.listByTenant(tenantId);
    const preLoadedPasswordCredUserIds = new Set<string>();
    if (opts.credentials) {
      const tenantUsersSnapshot = await opts.users.listByTenant(tenantId);
      for (const u of tenantUsersSnapshot) {
        const cred = await opts.credentials.getCredential(u.userId, 'email-password');
        if (cred) {
          preLoadedPasswordCredUserIds.add(u.userId);
        }
      }
    }

    let bumpedRevisionToPublish: number | undefined;
    const tenantResult = await runInDocumentTransaction(
      opts.docs,
      ensureSchemas,
      async (tx): Promise<TenantRbacMigrationResult> => {
        // 1. Strict 3-state tenant classification BEFORE writing roles (`S-507.9`, v7 P1-1)
        const tenantState = await classifyTenantRevisionState(tx, tenantId, opts.policyRevisions);
        if (tenantState === 'initialized-missing-revision') {
          throw new GatewayAuthError(
            'KB_AUTH_CONFIG_SYNC_FAILED',
            `Initialized tenant "${tenantId}" is missing its authoritative policyRevision document.`,
            { details: { tenantId } },
          );
        }
        if (tenantState === 'fresh' || tenantState === 'pre-adr') {
          await opts.policyRevisions.initializeForNewTenant(tenantId, tx);
        }
        await opts.roles.ensureBuiltInRoles(tenantId, tx);
        const syncedBuiltIn = await opts.roles.syncBuiltInRolePermissions(tenantId, tx);
        if (syncedBuiltIn) {
          await opts.policyRevisions.bumpRevision(tenantId, { tx, deferPublish: true });
        }

        // 1b. Idempotently add ADR-0076 quota permissions onto pre-existing built-in
        //     `org-admin` and `project-admin` roles without touching custom roles or `system:owner`.
        const addedOrgAdminQuotas = await opts.roles.addPermissionsToRoleIfMissing(
          tenantId,
          BUILTIN_ROLE_IDS.ORG_ADMIN,
          ADR_0075_QUOTA_PERMISSIONS,
          tx,
        );
        const addedProjectAdminQuotas = await opts.roles.addPermissionsToRoleIfMissing(
          tenantId,
          BUILTIN_ROLE_IDS.PROJECT_ADMIN,
          ADR_0075_QUOTA_PERMISSIONS,
          tx,
        );
        if (addedOrgAdminQuotas || addedProjectAdminQuotas) {
          bumpedRevisionToPublish = await opts.policyRevisions.bumpRevision(tenantId, {
            tx,
            deferPublish: true,
          });
        }

        const tenantUsers = await opts.users.listByTenant(tenantId, tx);
        const usersById = new Map(tenantUsers.map((u) => [u.userId, u]));

        // 2. Backfill `auth_provider_instances` & `user_identities` for local `email-password` accounts
        let backfilledIdentitiesCount = 0;
        if (
          opts.authProviderInstances &&
          opts.userIdentities &&
          preLoadedPasswordCredUserIds.size > 0
        ) {
          const emailPwInstance = await opts.authProviderInstances.registerOrVerifyInstance(
            {
              providerNamespaceId: `ns_builtin_email_password_${tenantId}`,
              tenantId,
              providerId: 'email-password',
              adapterPackageId: 'builtin:email-password',
              issuerOrDirectoryId: `local:email-password:${tenantId}`,
            },
            { tx, bumpRevision: false },
          );

          for (const userId of preLoadedPasswordCredUserIds) {
            const u = usersById.get(userId);
            if (!u) {
              continue;
            }
            const existingIdentity = await opts.userIdentities.findByExternalSubject(
              tenantId,
              emailPwInstance.providerNamespaceId,
              u.userId,
              tx,
            );
            if (!existingIdentity) {
              await opts.userIdentities.create(
                {
                  tenantId,
                  userId: u.userId,
                  providerNamespaceId: emailPwInstance.providerNamespaceId,
                  providerId: 'email-password',
                  externalId: u.userId,
                  ...(u.email ? { externalEmail: u.email } : {}),
                },
                { tx },
              );
              backfilledIdentitiesCount += 1;
            }
          }
        }

        // 3. Migrate legacy `memberships` rows (`tenant-member` -> `org-member`, `tenant-admin` -> `org-admin`)
        //    ONLY when this tenant has not yet initialized canonical RBAC (`R2-H1`).
        //    Otherwise restarting after an admin demotion would re-promote them from stale legacy rows!
        let migratedMembersCount = 0;
        const adminUserIds = new Set<string>();
        const existingOwner = await opts.users.findOwnerByTenant(tenantId, tx);
        const existingBindingsForTenant = await opts.roleBindings.listBindingsByTenant(tenantId, {
          tx,
        });
        const hasCanonicalRbac =
          existingOwner !== null || existingBindingsForTenant.length > 0;

        if (!hasCanonicalRbac) {
          for (const m of legacyMemberships) {
            const targetRoleId =
              m.groupId === 'tenant-admin'
                ? BUILTIN_ROLE_IDS.ORG_ADMIN
                : BUILTIN_ROLE_IDS.ORG_MEMBER;
            if (m.groupId === 'tenant-admin') {
              adminUserIds.add(m.userId);
            }
            await opts.roleBindings.addBinding(
              {
                tenantId,
                scopeType: 'organization',
                userId: m.userId,
                roleId: targetRoleId,
                originType: 'manual',
                originRef: 'migration:adr-0063',
                grantedBy: 'system:migration',
              },
              { tx, bumpRevision: false },
            );
            migratedMembersCount += 1;
          }
        }

        // Also include any users already holding `org-admin` bindings in `role_bindings`
        const existingOrgAdminBindings = await opts.roleBindings.listBindingsByTenant(tenantId, {
          scopeType: 'organization',
          roleId: BUILTIN_ROLE_IDS.ORG_ADMIN,
          tx,
        });
        for (const b of existingOrgAdminBindings) {
          adminUserIds.add(b.userId);
        }

        // 4. Idempotency check: if tenant ALREADY has an Owner, ensure `system:owner` binding and finish!
        if (existingOwner) {
          await opts.roleBindings.addBinding(
            {
              tenantId,
              scopeType: 'organization',
              userId: existingOwner.userId,
              roleId: BUILTIN_ROLE_IDS.SYSTEM_OWNER,
              originType: 'system',
              originRef: 'system:owner',
              grantedBy: 'system:migration',
            },
            { tx, bumpRevision: false },
          );
          return {
            tenantId,
            status: 'already-owned',
            ownerUserId: existingOwner.userId,
            candidateAdminUserIds: [...adminUserIds].sort(),
            migratedMembersCount,
            backfilledIdentitiesCount,
          };
        }

        // 4b. Sticky ambiguity guard (R3-C1): if a previous migration run already
        //     recorded `owner-ambiguous` for this tenant, NEVER re-evaluate singleton
        //     active admins after an admin is disabled or deleted.
        const [existingMigrationState] = await tx.find<RbacMigrationStateDoc>(
          RBAC_MIGRATION_STATE_COLLECTION,
          { tenantId: { $eq: tenantId } },
          { limit: 1 },
        );
        if (existingMigrationState?.status === 'owner-ambiguous') {
          return {
            tenantId,
            status: 'owner-ambiguous',
            ambiguityReason: existingMigrationState.ambiguityReason,
            candidateAdminUserIds: [...existingMigrationState.candidateAdminUserIds],
            migratedMembersCount,
            backfilledIdentitiesCount,
          };
        }

        // 4c. Bootstrap completion gate (`S-507`, `S-222.5`, `S-222.8`):
        //     Do NOT persist sticky `owner-ambiguous` when password OR passwordless
        //     first-install bootstrap failed on this startup.
        if (opts.skipOwnerPromotionTenants?.has(tenantId)) {
          return {
            tenantId,
            status: 'owner-ambiguous',
            ambiguityReason: 'no-active-admin',
            candidateAdminUserIds: [...adminUserIds].sort(),
            migratedMembersCount,
            backfilledIdentitiesCount,
          };
        }

        // 5. Strict Non-Guessing `Owner` Promotion Rule (`S-400.16`)
        const inactiveBootstrapUsers = tenantUsers.filter(
          (u) => u.bootstrapManaged === true && u.status !== 'active',
        );
        const activeAdmins = [...adminUserIds]
          .map((id) => usersById.get(id))
          .filter((u): u is NonNullable<typeof u> => u !== undefined && u.status === 'active');
        const activeBootstrapAdmins = activeAdmins.filter((u) => u.bootstrapManaged === true);

        let chosenOwnerUserId: string | undefined;
        let ambiguityReason: OwnerAmbiguityReason | undefined;

        if (inactiveBootstrapUsers.length > 0) {
          // A disabled or pending bootstrap admin makes ownership ambiguous; never silently guess another admin (`S-400.16c`)!
          ambiguityReason = 'bootstrap-admin-inactive';
        } else if (activeBootstrapAdmins.length === 1) {
          chosenOwnerUserId = activeBootstrapAdmins[0]!.userId;
        } else if (activeBootstrapAdmins.length === 0 && activeAdmins.length === 1) {
          chosenOwnerUserId = activeAdmins[0]!.userId;
        } else if (activeAdmins.length === 0) {
          ambiguityReason = 'no-active-admin';
        } else {
          // Multiple active `tenant-admin`s without unique bootstrap provenance: NEVER guess by timestamp (`S-400.16b`)!
          ambiguityReason = 'multiple-active-admins-without-unique-bootstrap';
        }

        if (chosenOwnerUserId) {
          await opts.users.setOwner(tenantId, chosenOwnerUserId, { tx });
            await opts.roleBindings.addBinding(
              {
                tenantId,
                scopeType: 'organization',
                userId: chosenOwnerUserId,
                roleId: BUILTIN_ROLE_IDS.SYSTEM_OWNER,
                originType: 'system',
                originRef: 'system:owner',
                grantedBy: 'system:migration',
              },
              { tx, bumpRevision: false },
            );
          if (opts.audit) {
            await opts.audit.append(
              {
                tenantId,
                action: 'rbac.migration.owner_promoted',
                targetId: chosenOwnerUserId,
                outcome: 'info',
                details: {
                  bootstrapProvenance: activeBootstrapAdmins.length === 1,
                },
              },
              { tx },
            );
          }
          return {
            tenantId,
            status: 'owner-promoted',
            ownerUserId: chosenOwnerUserId,
            candidateAdminUserIds: activeAdmins.map((u) => u.userId).sort(),
            migratedMembersCount,
            backfilledIdentitiesCount,
          };
        }

        // Ambiguous ownership: persist `owner-ambiguous` state atomically, preserve existing admins as `org-admin`, and emit prominent audit diagnostic
        const candidateIds = activeAdmins.map((u) => u.userId).sort();
        const recordedAt = nowFn();
        if (existingMigrationState) {
          await tx.updateOne<RbacMigrationStateDoc>(
            RBAC_MIGRATION_STATE_COLLECTION,
            { tenantId: { $eq: tenantId } },
            {
              $set: {
                status: 'owner-ambiguous',
                ...(ambiguityReason !== undefined ? { ambiguityReason } : {}),
                candidateAdminUserIds: candidateIds,
                recordedAt,
              },
            },
          );
        } else {
          await tx.insertOne<RbacMigrationStateDoc>(RBAC_MIGRATION_STATE_COLLECTION, {
            tenantId,
            status: 'owner-ambiguous',
            ...(ambiguityReason !== undefined ? { ambiguityReason } : {}),
            candidateAdminUserIds: candidateIds,
            recordedAt,
          });
        }
        if (opts.audit) {
          await opts.audit.append(
            {
              tenantId,
              action: 'rbac.migration.owner_ambiguous',
              outcome: 'conflict',
              details: {
                reason: ambiguityReason,
                candidateAdminUserIds: candidateIds,
                inactiveBootstrapUserIds: inactiveBootstrapUsers.map((u) => u.userId),
                nextCommand: `kb-create doctor --recover --tenant ${tenantId} --select-owner <userId>`,
              },
            },
            { tx },
          );
        }

        return {
          tenantId,
          status: 'owner-ambiguous',
          ambiguityReason,
          candidateAdminUserIds: candidateIds,
          migratedMembersCount,
          backfilledIdentitiesCount,
        };
      },
    );

    if (bumpedRevisionToPublish !== undefined) {
      await opts.policyRevisions.publishRevisionUpdate(tenantId, bumpedRevisionToPublish);
    }

    results.push(tenantResult);
  }

  return { tenants: results };
}
