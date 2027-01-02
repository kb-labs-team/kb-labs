/**
 * @module @kb-labs/gateway-auth/account-resolver
 *
 * Single-transaction `VerifiedIdentity` -> Platform `User` account resolution
 * (`ADR-0063` §2, `S-399.1`–`S-399.14`, `S-401.7`).
 *
 * Guarantees:
 * - Immutable `(tenantId, providerNamespaceId, externalId)` subject lookup.
 * - Collision-safe email rename: updates unused verified email in-place (`S-399.2`);
 *   never merges accounts when destination email belongs to another `User` (`S-399.9`),
 *   recording `conflictStatus: 'email_collision'` and emitting a security audit event.
 * - Passwordless invite activation with strict `emailVerified === true` (or
 *   `trustDirectoryEmail: true`), provider allowlist, deferred issuer-ceiling
 *   revalidation, `approvedPermissionsSnapshot` check, and atomic compare-and-set
 *   consumption (`S-399.1`, `S-399.7`, `S-399.10`).
 * - `Owner`-excluded automatic verified-email linking (`403 KB_AUTH_IDENTITY_CONFLICT`
 *   otherwise, `S-399.3`).
 * - Transactional JIT provisioning (`allowedDomains`, `requiredGroups`, concurrent
 *   unique-conflict convergence `S-399.4`, rollback safety `S-399.11`) vs `invite-only`.
 * - Bounded IdP Group -> Role synchronization (`originType: 'idp-sync', originRef: mappingId`)
 *   honoring `requireFreshClaims`, `maxGroupClaimAgeMs`, omitted `groups: undefined`
 *   vs authoritative `groups: []`, without ever touching `project_memberships.mode`
 *   or `blockIdpSync` (`S-399.5`, `S-399.12`–`S-399.14`, `S-401.7`).
 */

import { randomUUID } from 'node:crypto';
import {
  WILDCARD_PERMISSION,
  type HumanPrincipal,
  type VerifiedIdentity,
} from '@kb-labs/core-contracts';
import type {
  IDocumentDatabase,
  IDocumentTransaction,
} from '@kb-labs/core-platform/adapters';
import {
  canonicalizeIssuerOrDirectoryId,
  type AuthProviderInstanceRecord,
  type AuthProviderInstancesStore,
} from './auth-provider-instances-store.js';
import { assertMinimumAssurance, assertOwnerMutationAllowed } from './iam-guards.js';
import type { IdpGroupMappingsStore } from './idp-group-mappings-store.js';
import {
  assertInviteEligibleForMode,
  assertInviteSnapshotValid,
  normalizeInviteRoles,
  orgInviteSnapshotKey,
  projectInviteSnapshotKey,
  type InviteProjectPolicy,
  type InviteRecord,
  type InvitesStore,
} from './invites-store.js';
import type { UnifiedPolicyDecisionPoint } from './policy-pdp.js';
import type { PolicyRevisionsStore } from './policy-revisions-store.js';
import type { ProjectMembershipsStore } from './project-memberships-store.js';
import { GatewayAuthError } from './rbac-errors.js';
import type { RoleBindingsStore } from './role-bindings-store.js';
import { BUILTIN_ROLE_IDS, type RolesStore } from './roles-store.js';
import type { SecurityAuditStore } from './security-audit-store.js';
import { isUniqueIndexConflict } from './store-errors.js';
import { runInDocumentTransaction } from './tx-runner.js';
import type { UserIdentitiesStore, UserIdentityRecord } from './user-identities-store.js';
import {
  canonicalizeEmail,
  canonicalizeUsername,
  type User,
  type UsersStore,
} from './users-store.js';

export interface AccountProvisioningConfig {
  readonly mode: 'invite-only' | 'jit';
  readonly allowedDomains?: readonly string[];
  readonly requiredGroups?: readonly string[];
  /** Baseline org role granted on JIT onboarding (`'org-member'` default or `'guest'`; never `'system:owner'` or `'org-admin'`). */
  readonly defaultOrgRoleId?: string;
}

export interface AccountResolveInput {
  readonly tenantId: string;
  readonly providerId: string;
  readonly providerNamespaceId: string;
  readonly expectedIssuerOrDirectoryId?: string;
  readonly identity: VerifiedIdentity;
  readonly provisioning?: AccountProvisioningConfig;
  readonly inviteToken?: string;
  /** Reauthenticated human browser principal explicitly linking their own account (`/account/identities/link`). */
  readonly interactiveLinkPrincipal?: HumanPrincipal;
  /** Optional fault-injection hook executed inside the DB transaction before commit (`S-399.11`). */
  readonly onBeforeCommitTx?: (tx: IDocumentTransaction) => Promise<void>;
}

export type AccountResolutionOutcome =
  | 'existing-identity'
  | 'invite-activated'
  | 'linked-existing-user'
  | 'jit-provisioned';

export interface AccountResolveResult {
  readonly user: User;
  readonly userIdentity: UserIdentityRecord;
  readonly outcome: AccountResolutionOutcome;
  readonly policyRevision: number;
}

export interface AccountResolverOptions {
  readonly docs: IDocumentDatabase;
  readonly users: UsersStore;
  readonly userIdentities: UserIdentitiesStore;
  readonly authProviderInstances: AuthProviderInstancesStore;
  readonly invites: InvitesStore;
  readonly roles: RolesStore;
  readonly roleBindings: RoleBindingsStore;
  readonly projectMemberships: ProjectMembershipsStore;
  readonly idpGroupMappings: IdpGroupMappingsStore;
  readonly policyRevisions: PolicyRevisionsStore;
  readonly pdp: UnifiedPolicyDecisionPoint;
  readonly audit?: SecurityAuditStore;
  /** Optional dynamic tenant provisioning resolver (falls back to `input.provisioning`, then `invite-only`). */
  readonly getProvisioning?: (
    tenantId: string,
    tx?: IDocumentTransaction,
  ) => Promise<AccountProvisioningConfig>;
  readonly projectExists?: (
    tenantId: string,
    projectId: string,
    tx?: IDocumentTransaction,
  ) => Promise<boolean>;
  readonly now?: () => number;
}

function isPermissionsSubset(
  candidate: readonly string[],
  ceiling: readonly string[],
): boolean {
  if (ceiling.includes(WILDCARD_PERMISSION)) {
    return !candidate.includes(WILDCARD_PERMISSION);
  }
  const set = new Set(ceiling);
  return candidate.every((p) => p !== WILDCARD_PERMISSION && set.has(p));
}

export interface ValidateInviteAuthorizationResult {
  readonly orgRoleIds: string[];
  readonly projectPolicies: InviteProjectPolicy[];
}

export interface ValidateInviteAuthorizationDeps {
  readonly invite: InviteRecord;
  readonly tenantId: string;
  readonly users: UsersStore;
  readonly roles: RolesStore;
  readonly roleBindings: RoleBindingsStore;
  readonly projectMemberships: ProjectMembershipsStore;
  readonly pdp: UnifiedPolicyDecisionPoint;
  readonly projectExists?: (
    tenantId: string,
    projectId: string,
    tx?: IDocumentTransaction,
  ) => Promise<boolean>;
  readonly onDenial?: (denial: {
    action: string;
    code: string;
    targetId?: string;
    details?: Record<string, unknown>;
  }) => void;
}

/**
 * Shared invite role, snapshot, deleted-project, and issuer privilege-ceiling
 * validation executed inside the activation transaction by both `AccountResolver`
 * (SSO passwordless invites) and `UserAuthService.activate()` (password invites)
 * (`R2-C2`, `R2-M1`, `R2-M2`, `R3-H7`, `S-399.7e/f`).
 */
export async function validateInviteAuthorizationInTx(
  input: ValidateInviteAuthorizationDeps,
  tx: IDocumentTransaction,
): Promise<ValidateInviteAuthorizationResult> {
  const { invite, tenantId, users, roles, roleBindings, projectMemberships, pdp } = input;
  const emitDenial = input.onDenial ?? (() => undefined);

  const { orgRoleIds, projectPolicies } = normalizeInviteRoles(invite);

  if (
    orgRoleIds.includes(BUILTIN_ROLE_IDS.SYSTEM_OWNER) ||
    projectPolicies.some((p) => p.roleIds.includes(BUILTIN_ROLE_IDS.SYSTEM_OWNER))
  ) {
    emitDenial({
      action: 'auth.invite.system_owner_blocked',
      code: 'KB_AUTH_PRIVILEGE_ESCALATION',
      targetId: invite.inviteId,
    });
    throw new GatewayAuthError(
      'KB_AUTH_PRIVILEGE_ESCALATION',
      'Invitations may never grant system:owner.',
    );
  }

  // Revalidate role existence + canonical `approvedPermissionsSnapshot` (`C3`, `S-399.7f`)
  const isAdvancedInvite =
    (invite.orgRoleIds !== undefined && invite.orgRoleIds.length > 0) ||
    (invite.projectPolicies !== undefined && invite.projectPolicies.length > 0);
  if (isAdvancedInvite) {
    try {
      assertInviteSnapshotValid(invite);
    } catch (err) {
      emitDenial({
        action: 'auth.invite.snapshot_invalid',
        code: 'KB_AUTH_PRIVILEGE_ESCALATION',
        targetId: invite.inviteId,
      });
      throw err;
    }
  }

  const orgPermsToGrant = new Set<string>();
  for (const roleId of orgRoleIds) {
    const role = await roles.getRole(tenantId, roleId, tx);
    if (!role || role.scope !== 'organization') {
      throw new GatewayAuthError(
        'KB_AUTH_INVALID_INVITE',
        `Invited organization role "${roleId}" no longer exists.`,
      );
    }
    const orgKey = orgInviteSnapshotKey(roleId);
    const snapshotEntry = invite.approvedPermissionsSnapshot?.[orgKey];
    if (isAdvancedInvite && !Array.isArray(snapshotEntry)) {
      emitDenial({
        action: 'auth.invite.snapshot_missing',
        code: 'KB_AUTH_PRIVILEGE_ESCALATION',
        targetId: invite.inviteId,
        details: { roleId, snapshotKey: orgKey },
      });
      throw new GatewayAuthError(
        'KB_AUTH_PRIVILEGE_ESCALATION',
        `Organization role "${roleId}" is missing from approvedPermissionsSnapshot.`,
      );
    }
    if (snapshotEntry !== undefined) {
      const snapshotSet = new Set(snapshotEntry);
      if (role.permissions.some((p) => !snapshotSet.has(p))) {
        emitDenial({
          action: 'auth.invite.snapshot_exceeded',
          code: 'KB_AUTH_PRIVILEGE_ESCALATION',
          targetId: invite.inviteId,
          details: { roleId, snapshotKey: orgKey },
        });
        throw new GatewayAuthError(
          'KB_AUTH_PRIVILEGE_ESCALATION',
          `Role "${roleId}" expanded beyond approvedPermissionsSnapshot since invite issuance.`,
        );
      }
    }
    for (const p of role.permissions) {
      orgPermsToGrant.add(p);
    }
  }

  const projectPermsByProject = new Map<string, Set<string>>();
  for (const policy of projectPolicies) {
    const projAccess = await projectMemberships.getProjectAccess(
      tenantId,
      policy.projectId,
      tx,
    );
    if (projAccess?.deleted === true) {
      throw new GatewayAuthError(
        'KB_RUNTIME_RESOURCE_NOT_FOUND',
        `Invited target project "${policy.projectId}" has been deleted.`,
        { details: { projectId: policy.projectId } },
      );
    }
    if (!input.projectExists) {
      throw new GatewayAuthError(
        'KB_RUNTIME_RESOURCE_NOT_FOUND',
        `Authoritative project existence checker is unavailable for invited target project "${policy.projectId}".`,
        { details: { projectId: policy.projectId, reason: 'project_not_found' } },
      );
    }
    if (!(await input.projectExists(tenantId, policy.projectId, tx))) {
      throw new GatewayAuthError(
        'KB_RUNTIME_RESOURCE_NOT_FOUND',
        `Invited target project "${policy.projectId}" does not exist.`,
        { details: { projectId: policy.projectId, reason: 'project_not_found' } },
      );
    }
    const pSet = projectPermsByProject.get(policy.projectId) ?? new Set<string>();
    for (const roleId of policy.roleIds) {
      const role = await roles.getRole(tenantId, roleId, tx);
      if (!role || role.scope !== 'project') {
        throw new GatewayAuthError(
          'KB_AUTH_INVALID_INVITE',
          `Invited project role "${roleId}" no longer exists.`,
        );
      }
      const snapshotKey = projectInviteSnapshotKey(policy.projectId, roleId);
      const snapshotEntry = invite.approvedPermissionsSnapshot?.[snapshotKey];
      if (!Array.isArray(snapshotEntry)) {
        emitDenial({
          action: 'auth.invite.snapshot_missing',
          code: 'KB_AUTH_PRIVILEGE_ESCALATION',
          targetId: invite.inviteId,
          details: { roleId, projectId: policy.projectId, snapshotKey },
        });
        throw new GatewayAuthError(
          'KB_AUTH_PRIVILEGE_ESCALATION',
          `Project role "${roleId}" on project "${policy.projectId}" is missing from approvedPermissionsSnapshot.`,
        );
      }
      const snapshotSet = new Set(snapshotEntry);
      if (role.permissions.some((p) => !snapshotSet.has(p))) {
        emitDenial({
          action: 'auth.invite.snapshot_exceeded',
          code: 'KB_AUTH_PRIVILEGE_ESCALATION',
          targetId: invite.inviteId,
          details: { roleId, projectId: policy.projectId, snapshotKey },
        });
        throw new GatewayAuthError(
          'KB_AUTH_PRIVILEGE_ESCALATION',
          `Role "${roleId}" expanded beyond approvedPermissionsSnapshot since invite issuance.`,
        );
      }
      for (const p of role.permissions) {
        pSet.add(p);
      }
    }
    projectPermsByProject.set(policy.projectId, pSet);
  }

  // Revalidate issuer's live Privilege Ceiling unless durableInviteDelegation was issued by an active Owner/org-admin (`H3`, `S-399.7e`)
  const issuerUser = await users.getById(invite.createdBy, tx);
  if (!issuerUser || issuerUser.tenantId !== tenantId) {
    emitDenial({
      action: 'auth.invite.issuer_missing',
      code: 'KB_AUTH_FORBIDDEN',
      targetId: invite.inviteId,
      details: { createdBy: invite.createdBy },
    });
    throw new GatewayAuthError(
      'KB_AUTH_FORBIDDEN',
      'Invitation issuer could not be resolved to an active user in this tenant.',
    );
  }

  let skipIssuerCeiling = false;
  if (invite.durableInviteDelegation === true && issuerUser.status === 'active') {
    if (issuerUser.isOwner === true) {
      skipIssuerCeiling = true;
    } else {
      const issuerBindings = await roleBindings.listBindingsForUser(
        tenantId,
        issuerUser.userId,
        { scopeType: 'organization', includeLegacyFallback: false, tx },
      );
      if (issuerBindings.some((b) => b.roleId === BUILTIN_ROLE_IDS.ORG_ADMIN)) {
        skipIssuerCeiling = true;
      }
    }
  }

  if (!skipIssuerCeiling) {
    if (issuerUser.status !== 'active') {
      emitDenial({
        action: 'auth.invite.issuer_inactive',
        code: 'KB_AUTH_PRIVILEGE_ESCALATION',
        targetId: invite.inviteId,
      });
      throw new GatewayAuthError(
        'KB_AUTH_PRIVILEGE_ESCALATION',
        'Invitation issuer is no longer active.',
      );
    }
    const issuerOrg = await pdp.enumerateScopedPermissionsInTx(
      {
        kind: 'human',
        userId: issuerUser.userId,
        tenantId,
        assurance: 'browser-operator',
      },
      undefined,
      tx,
    );
    if (!isPermissionsSubset([...orgPermsToGrant], issuerOrg.permissions)) {
      emitDenial({
        action: 'auth.invite.issuer_ceiling_demoted',
        code: 'KB_AUTH_PRIVILEGE_ESCALATION',
        targetId: invite.inviteId,
      });
      throw new GatewayAuthError(
        'KB_AUTH_PRIVILEGE_ESCALATION',
        'Invitation issuer no longer holds sufficient organization ceiling for this invite.',
      );
    }

    for (const [projectId, reqPerms] of projectPermsByProject) {
      const issuerProj = await pdp.enumerateScopedPermissionsInTx(
        {
          kind: 'human',
          userId: issuerUser.userId,
          tenantId,
          assurance: 'browser-operator',
        },
        { projectId },
        tx,
      );
      if (!isPermissionsSubset([...reqPerms], issuerProj.permissions)) {
        emitDenial({
          action: 'auth.invite.issuer_ceiling_demoted',
          code: 'KB_AUTH_PRIVILEGE_ESCALATION',
          targetId: invite.inviteId,
          details: { projectId },
        });
        throw new GatewayAuthError(
          'KB_AUTH_PRIVILEGE_ESCALATION',
          `Invitation issuer no longer holds sufficient ceiling on project "${projectId}".`,
        );
      }
    }
  }

  return { orgRoleIds, projectPolicies };
}

export class AccountResolver {
  private readonly now: () => number;

  constructor(private readonly opts: AccountResolverOptions) {
    this.now = opts.now ?? Date.now;
  }

  async resolve(input: AccountResolveInput): Promise<AccountResolveResult> {
    if (
      !input.identity ||
      typeof input.identity.externalId !== 'string' ||
      input.identity.externalId.trim() === ''
    ) {
      throw new GatewayAuthError(
        'KB_RUNTIME_INPUT_INVALID',
        'VerifiedIdentity.externalId must be a non-empty string.',
        { details: { field: 'externalId' } },
      );
    }

    try {
      return await this.resolveOnce(input);
    } catch (error) {
      // Multi-process concurrent JIT race convergence (`S-399.4`): if another worker
      // inserted `(tenantId, providerNamespaceId, externalId)` concurrently, retry once
      // so the second caller resolves the newly committed subject cleanly.
      if (isUniqueIndexConflict(error) && !input.inviteToken) {
        return this.resolveOnce(input);
      }
      throw error;
    }
  }

  private async resolveOnce(input: AccountResolveInput): Promise<AccountResolveResult> {
    const {
      docs,
      users,
      userIdentities,
      authProviderInstances,
      invites,
      roles,
      roleBindings,
      projectMemberships,
      idpGroupMappings,
      policyRevisions,
      pdp,
      audit,
    } = this.opts;

    const ensureSchemas: Array<() => Promise<void>> = [
      () => users.ensureSchema(),
      () => userIdentities.ensureSchema(),
      () => authProviderInstances.ensureSchema(),
      () => invites.ensureSchema(),
      () => roles.ensureSchema(),
      () => roleBindings.ensureSchema(),
      () => projectMemberships.ensureSchema(),
      () => idpGroupMappings.ensureSchema(),
      () => policyRevisions.ensureSchema(),
    ];
    if (audit) {
      ensureSchemas.push(() => audit.ensureSchema());
    }

    let pendingDenialAudit:
      | {
          action: string;
          code: string;
          targetId?: string;
          details?: Record<string, unknown>;
        }
      | undefined;
    let bumpedRevisionToPublish: number | undefined;

    try {
      const result = await runInDocumentTransaction(
        docs,
        ensureSchemas,
        async (tx): Promise<AccountResolveResult> => {
          const ts = this.now();
          const externalId = input.identity.externalId.trim();

          // 0. Verify provider instance & immutable `providerNamespaceId` (`S-399.8`)
          const providerInstance = await this.verifyProviderInstance(input, tx, (denial) => {
            pendingDenialAudit = denial;
          });

          const assurance = providerInstance.assurancePolicy ?? {};
          const canonicalEmail =
            input.identity.email && input.identity.email.trim() !== ''
              ? canonicalizeEmail(input.identity.email)
              : undefined;
          // Separate evidence predicates (ADR-0063 §2, `H2`, `S-399.3`):
          // - Automatic existing-account linking STRICTLY requires explicit `emailVerified === true`.
          // - Non-linking directory operations (email rename, invite acceptance) may also accept `trustDirectoryEmail === true`.
          const isExplicitlyVerifiedEmail =
            canonicalEmail !== undefined && input.identity.emailVerified === true;
          const isEmailVerified =
            canonicalEmail !== undefined &&
            (input.identity.emailVerified === true || assurance.trustDirectoryEmail === true);

          const canonicalUserHandle =
            input.identity.username && input.identity.username.trim() !== ''
              ? canonicalizeUsername(input.identity.username)
              : undefined;
          const isUsernameImmutable =
            canonicalUserHandle !== undefined &&
            input.identity.usernameImmutable === true &&
            assurance.immutableUsername === true;

          const isAuthoritativeGroups =
            Array.isArray(input.identity.groups) && input.identity.groupsComplete !== false;

          await roles.ensureBuiltInRoles(input.tenantId, tx);
          const authoritativeRevision = await policyRevisions.getAuthoritativeRevision(
            input.tenantId,
            tx,
          );
          if (authoritativeRevision === null) {
            throw new GatewayAuthError(
              'KB_AUTH_CONFIG_SYNC_FAILED',
              `Missing authoritative policy revision for tenant "${input.tenantId}".`,
            );
          }

          // ── Branch 1: Primary `(tenantId, providerNamespaceId, externalId)` Lookup (`S-399.2`, `S-399.6`, `S-399.9`)
          const existingIdentity = await userIdentities.findByExternalSubject(
            input.tenantId,
            input.providerNamespaceId,
            externalId,
            tx,
          );
          if (existingIdentity) {
            let user = await users.getById(existingIdentity.userId, tx);
            if (!user || user.tenantId !== input.tenantId || user.status !== 'active') {
              pendingDenialAudit = {
                action: 'auth.login.inactive_user_denied',
                code: 'KB_AUTH_USER_INACTIVE',
                targetId: existingIdentity.userId,
              };
              throw new GatewayAuthError(
                'KB_AUTH_USER_INACTIVE',
                'Platform user account is disabled or inactive.',
              );
            }

            let conflictStatus: 'none' | 'email_collision' = existingIdentity.conflictStatus;
            if (canonicalEmail !== undefined) {
              if (canonicalEmail === user.email) {
                conflictStatus = 'none';
              } else if (isEmailVerified) {
                const emailOwner = await users.findByEmailTenant(
                  canonicalEmail,
                  input.tenantId,
                  tx,
                );
                if (!emailOwner) {
                  // Unused verified email in tenant -> update `users.email` in-place (`S-399.2`)
                  user = await users.updateEmail(user.userId, canonicalEmail, { tx });
                  conflictStatus = 'none';
                } else if (emailOwner.userId !== user.userId) {
                  // Email belongs to ANOTHER User -> NEVER merge or overwrite (`S-399.9`)!
                  conflictStatus = 'email_collision';
                  if (audit) {
                    await audit.append(
                      {
                        tenantId: input.tenantId,
                        action: 'auth.identity.email_collision',
                        actorId: user.userId,
                        targetId: emailOwner.userId,
                        outcome: 'conflict',
                        details: {
                          providerNamespaceId: input.providerNamespaceId,
                          externalId,
                          collidingEmail: canonicalEmail,
                        },
                      },
                      { tx },
                    );
                  }
                }
              }
            }

            const updatedIdentity = await userIdentities.updateOnLogin(
              existingIdentity.identityId,
              {
                ...(canonicalEmail !== undefined ? { externalEmail: canonicalEmail } : {}),
                ...(canonicalUserHandle !== undefined
                  ? { externalUsername: canonicalUserHandle }
                  : {}),
                ...(isAuthoritativeGroups ? { lastAuthoritativeGroupsAt: ts } : {}),
                conflictStatus,
                lastLoginAt: ts,
              },
              { tx },
            );

            const groupMutated = await this.reconcileIdpGroups(
              {
                tenantId: input.tenantId,
                userId: user.userId,
                providerNamespaceId: input.providerNamespaceId,
                identity: input.identity,
                userIdentity: updatedIdentity,
                ts,
              },
              tx,
            );

            if (input.onBeforeCommitTx) {
              await input.onBeforeCommitTx(tx);
            }

            let rev = authoritativeRevision;
            if (groupMutated || isAuthoritativeGroups) {
              rev = await policyRevisions.bumpRevision(input.tenantId, {
                tx,
                deferPublish: true,
              });
              bumpedRevisionToPublish = rev;
            }

            return {
              user,
              userIdentity: updatedIdentity,
              outcome: 'existing-identity',
              policyRevision: rev,
            };
          }

          // ── Branch 2: Interactive Reauthenticated Browser Account Linking (`/account/identities/link`)
          if (input.interactiveLinkPrincipal) {
            assertMinimumAssurance(input.interactiveLinkPrincipal, 'browser-operator');
            if (input.interactiveLinkPrincipal.tenantId !== input.tenantId) {
              throw new GatewayAuthError('KB_AUTH_FORBIDDEN', 'Cross-tenant identity link denied.');
            }
            const targetUser = await users.getById(input.interactiveLinkPrincipal.userId, tx);
            if (!targetUser || targetUser.status !== 'active') {
              throw new GatewayAuthError('KB_AUTH_USER_INACTIVE', 'Target user is inactive.');
            }
            await assertOwnerMutationAllowed(
              input.interactiveLinkPrincipal,
              targetUser,
              'external-identity-link',
              { audit, users },
            );

            const createdIdentity = await userIdentities.create(
              {
                tenantId: input.tenantId,
                userId: targetUser.userId,
                providerNamespaceId: input.providerNamespaceId,
                providerId: input.providerId,
                externalId,
                ...(canonicalEmail !== undefined ? { externalEmail: canonicalEmail } : {}),
                ...(canonicalUserHandle !== undefined
                  ? { externalUsername: canonicalUserHandle }
                  : {}),
                ...(isAuthoritativeGroups ? { lastAuthoritativeGroupsAt: ts } : {}),
              },
              { tx },
            );

            await this.reconcileIdpGroups(
              {
                tenantId: input.tenantId,
                userId: targetUser.userId,
                providerNamespaceId: input.providerNamespaceId,
                identity: input.identity,
                userIdentity: createdIdentity,
                ts,
              },
              tx,
            );

            if (input.onBeforeCommitTx) {
              await input.onBeforeCommitTx(tx);
            }

            const rev = await policyRevisions.bumpRevision(input.tenantId, {
              tx,
              deferPublish: true,
            });
            bumpedRevisionToPublish = rev;

            return {
              user: targetUser,
              userIdentity: createdIdentity,
              outcome: 'linked-existing-user',
              policyRevision: rev,
            };
          }

          // ── Branch 3: Passwordless Invite Activation (`S-399.1`, `S-399.7`, `S-399.10`, `S-399.11`)
          let candidateInvite: InviteRecord | null = null;
          if (input.inviteToken) {
            const found = await invites.findByToken(input.inviteToken, tx);
            if (found.kind !== 'ok' || found.invite.tenantId !== input.tenantId) {
              pendingDenialAudit = {
                action: 'auth.invite.invalid_token',
                code: 'KB_AUTH_INVALID_INVITE',
              };
              throw new GatewayAuthError(
                'KB_AUTH_INVALID_INVITE',
                'Invitation token is invalid, expired, or already consumed.',
              );
            }
            candidateInvite = found.invite;
          } else {
            candidateInvite = await invites.findActiveForIdentity(
              {
                tenantId: input.tenantId,
                email: canonicalEmail,
                username: canonicalUserHandle,
              },
              tx,
            );
          }

          if (candidateInvite && (input.inviteToken || candidateInvite.authMode !== 'password')) {
            try {
              assertInviteEligibleForMode(candidateInvite, 'sso', {
                passwordEnabled: true,
                providerNamespaceId: input.providerNamespaceId,
                activeExternalProviderNamespaces: new Set([providerInstance.providerNamespaceId]),
              });
            } catch (err) {
              pendingDenialAudit = {
                action:
                  candidateInvite.authMode === 'password'
                    ? 'auth.invite.mode_mismatch'
                    : 'auth.invite.provider_not_allowed',
                code: 'KB_AUTH_INVALID_INVITE',
                targetId: candidateInvite.inviteId,
                details: {
                  providerNamespaceId: input.providerNamespaceId,
                  authMode: candidateInvite.authMode,
                },
              };
              throw err;
            }
            return this.activatePasswordlessInvite(
              {
                invite: candidateInvite,
                input,
                externalId,
                canonicalEmail,
                isEmailVerified,
                canonicalUserHandle,
                isUsernameImmutable,
                isAuthoritativeGroups,
                ts,
                onDenial: (d) => {
                  pendingDenialAudit = d;
                },
                onBumpedRevision: (rev) => {
                  bumpedRevisionToPublish = rev;
                },
              },
              tx,
            );
          }

          // ── Branch 4: Existing Active User Email Match (Verified Linking vs Conflict `S-399.3`)
          if (canonicalEmail !== undefined) {
            const existingEmailUser = await users.findByEmailTenant(
              canonicalEmail,
              input.tenantId,
              tx,
            );
            if (existingEmailUser) {
              const allowAutoLink =
                assurance.allowVerifiedEmailLinking === true &&
                isExplicitlyVerifiedEmail &&
                existingEmailUser.isOwner !== true &&
                existingEmailUser.status === 'active';

              if (!allowAutoLink) {
                pendingDenialAudit = {
                  action: 'auth.identity.auto_link_denied',
                  code: 'KB_AUTH_IDENTITY_CONFLICT',
                  targetId: existingEmailUser.userId,
                  details: {
                    providerNamespaceId: input.providerNamespaceId,
                    emailVerified: isExplicitlyVerifiedEmail,
                    trustDirectoryEmail: assurance.trustDirectoryEmail === true,
                    targetIsOwner: existingEmailUser.isOwner === true,
                    allowVerifiedEmailLinking: assurance.allowVerifiedEmailLinking === true,
                  },
                };
                throw new GatewayAuthError(
                  'KB_AUTH_IDENTITY_CONFLICT',
                  'External identity collides with an existing local user and automatic linking is not permitted.',
                );
              }

              const linkedIdentity = await userIdentities.create(
                {
                  tenantId: input.tenantId,
                  userId: existingEmailUser.userId,
                  providerNamespaceId: input.providerNamespaceId,
                  providerId: input.providerId,
                  externalId,
                  externalEmail: canonicalEmail,
                  ...(canonicalUserHandle !== undefined
                    ? { externalUsername: canonicalUserHandle }
                    : {}),
                  ...(isAuthoritativeGroups ? { lastAuthoritativeGroupsAt: ts } : {}),
                },
                { tx },
              );

              await this.reconcileIdpGroups(
                {
                  tenantId: input.tenantId,
                  userId: existingEmailUser.userId,
                  providerNamespaceId: input.providerNamespaceId,
                  identity: input.identity,
                  userIdentity: linkedIdentity,
                  ts,
                },
                tx,
              );

              if (input.onBeforeCommitTx) {
                await input.onBeforeCommitTx(tx);
              }

              const rev = await policyRevisions.bumpRevision(input.tenantId, {
                tx,
                deferPublish: true,
              });
              bumpedRevisionToPublish = rev;

              return {
                user: existingEmailUser,
                userIdentity: linkedIdentity,
                outcome: 'linked-existing-user',
                policyRevision: rev,
              };
            }
          }

          // ── Branch 5: JIT Provisioning vs Invite-Only (`S-399.1`, `S-399.4`, `S-399.11`)
          const effectiveProvisioning =
            input.provisioning ??
            (this.opts.getProvisioning
              ? await this.opts.getProvisioning(input.tenantId, tx)
              : undefined);
          const provisioningMode = effectiveProvisioning?.mode ?? 'invite-only';
          if (provisioningMode !== 'jit') {
            pendingDenialAudit = {
              action: 'auth.login.uninvited_denied',
              code: 'KB_AUTH_INVALID_CREDENTIALS',
              details: { providerNamespaceId: input.providerNamespaceId, mode: 'invite-only' },
            };
            throw new GatewayAuthError(
              'KB_AUTH_INVALID_CREDENTIALS',
              'Authentication denied: user is not provisioned in invite-only mode.',
              { details: { reason: 'uninvited' } },
            );
          }

          const isJitIdentityVerified =
            isEmailVerified ||
            isUsernameImmutable ||
            assurance.trustDirectoryIdentity === true;
          if (!isJitIdentityVerified) {
            pendingDenialAudit = {
              action: 'auth.jit.unverified_identity_denied',
              code: 'KB_AUTH_INVALID_CREDENTIALS',
              details: { providerNamespaceId: input.providerNamespaceId },
            };
            throw new GatewayAuthError(
              'KB_AUTH_INVALID_CREDENTIALS',
              'JIT provisioning requires a verified email or trusted directory identity.',
              { details: { reason: 'unverified_identity' } },
            );
          }

          if (effectiveProvisioning?.allowedDomains && effectiveProvisioning.allowedDomains.length > 0) {
            const atIdx = canonicalEmail ? canonicalEmail.lastIndexOf('@') : -1;
            const emailDomain = atIdx > 0 ? canonicalEmail!.slice(atIdx + 1).toLowerCase() : '';
            const allowedSet = new Set(
              effectiveProvisioning.allowedDomains.map((d) => d.trim().toLowerCase()),
            );
            if (!emailDomain || !allowedSet.has(emailDomain)) {
              pendingDenialAudit = {
                action: 'auth.jit.domain_denied',
                code: 'KB_AUTH_INVALID_CREDENTIALS',
                details: { emailDomain },
              };
              throw new GatewayAuthError(
                'KB_AUTH_INVALID_CREDENTIALS',
                `JIT provisioning denied for domain "${emailDomain || 'none'}".`,
                { details: { reason: 'domain_not_allowed' } },
              );
            }
          }

          if (effectiveProvisioning?.requiredGroups && effectiveProvisioning.requiredGroups.length > 0) {
            const groupSet = new Set(isAuthoritativeGroups ? input.identity.groups : []);
            const hasAllRequired = effectiveProvisioning.requiredGroups.every((g) => groupSet.has(g));
            if (!hasAllRequired) {
              pendingDenialAudit = {
                action: 'auth.jit.required_groups_denied',
                code: 'KB_AUTH_INVALID_CREDENTIALS',
              };
              throw new GatewayAuthError(
                'KB_AUTH_INVALID_CREDENTIALS',
                'JIT provisioning denied: required upstream group membership missing.',
                { details: { reason: 'required_groups_missing' } },
              );
            }
          }

          const defaultOrgRoleId =
            effectiveProvisioning?.defaultOrgRoleId ?? BUILTIN_ROLE_IDS.ORG_MEMBER;
          if (
            defaultOrgRoleId === BUILTIN_ROLE_IDS.SYSTEM_OWNER ||
            defaultOrgRoleId === BUILTIN_ROLE_IDS.ORG_ADMIN
          ) {
            throw new GatewayAuthError(
              'KB_AUTH_PRIVILEGE_ESCALATION',
              `JIT provisioning may never grant "${defaultOrgRoleId}".`,
            );
          }
          const verifiedDefaultRole = await roles.getRole(input.tenantId, defaultOrgRoleId, tx);
          if (!verifiedDefaultRole || verifiedDefaultRole.scope !== 'organization') {
            throw new GatewayAuthError(
              'KB_RUNTIME_INPUT_INVALID',
              `Invalid JIT defaultOrgRoleId "${defaultOrgRoleId}".`,
            );
          }

          const jitUserId = randomUUID();
          const createdUser = await users.create(
            {
              userId: jitUserId,
              tenantId: input.tenantId,
              ...(canonicalEmail !== undefined ? { email: canonicalEmail } : {}),
              ...(canonicalUserHandle !== undefined ? { username: canonicalUserHandle } : {}),
              ...(input.identity.displayName !== undefined
                ? { displayName: input.identity.displayName }
                : {}),
              status: 'active',
              isOwner: false,
            },
            { tx },
          );

          const createdIdentity = await userIdentities.create(
            {
              tenantId: input.tenantId,
              userId: jitUserId,
              providerNamespaceId: input.providerNamespaceId,
              providerId: input.providerId,
              externalId,
              ...(canonicalEmail !== undefined ? { externalEmail: canonicalEmail } : {}),
              ...(canonicalUserHandle !== undefined
                ? { externalUsername: canonicalUserHandle }
                : {}),
              ...(isAuthoritativeGroups ? { lastAuthoritativeGroupsAt: ts } : {}),
            },
            { tx },
          );

          await roleBindings.addBinding(
            {
              tenantId: input.tenantId,
              scopeType: 'organization',
              userId: jitUserId,
              roleId: defaultOrgRoleId,
              originType: 'system',
              originRef: 'jit-provisioning',
              grantedBy: 'system:jit',
            },
            { tx, bumpRevision: false },
          );

          await this.reconcileIdpGroups(
            {
              tenantId: input.tenantId,
              userId: jitUserId,
              providerNamespaceId: input.providerNamespaceId,
              identity: input.identity,
              userIdentity: createdIdentity,
              ts,
            },
            tx,
          );

          if (input.onBeforeCommitTx) {
            await input.onBeforeCommitTx(tx);
          }

          const rev = await policyRevisions.bumpRevision(input.tenantId, {
            tx,
            deferPublish: true,
          });
          bumpedRevisionToPublish = rev;

          return {
            user: createdUser,
            userIdentity: createdIdentity,
            outcome: 'jit-provisioned',
            policyRevision: rev,
          };
        },
      );

      if (bumpedRevisionToPublish !== undefined) {
        await policyRevisions.publishRevisionUpdate(input.tenantId, bumpedRevisionToPublish);
      }
      pdp.clearCaches();
      return result;
    } catch (error) {
      if (pendingDenialAudit && audit) {
        await audit.append({
          tenantId: input.tenantId,
          action: pendingDenialAudit.action,
          ...(pendingDenialAudit.targetId !== undefined
            ? { targetId: pendingDenialAudit.targetId }
            : {}),
          outcome:
            pendingDenialAudit.code === 'KB_AUTH_IDENTITY_CONFLICT' ? 'conflict' : 'deny',
          code: pendingDenialAudit.code,
          details: pendingDenialAudit.details,
        });
      }
      throw error;
    }
  }

  private async verifyProviderInstance(
    input: AccountResolveInput,
    tx: IDocumentTransaction,
    onDenial: (denial: {
      action: string;
      code: string;
      targetId?: string;
      details?: Record<string, unknown>;
    }) => void,
  ): Promise<AuthProviderInstanceRecord> {
    const instance = await this.opts.authProviderInstances.getByNamespaceId(
      input.providerNamespaceId,
      tx,
    );
    if (
      !instance ||
      instance.tenantId !== input.tenantId ||
      instance.providerId !== input.providerId ||
      instance.status !== 'active'
    ) {
      onDenial({
        action: 'auth.provider.namespace_invalid',
        code: 'KB_AUTH_IDENTITY_CONFLICT',
        targetId: input.providerNamespaceId,
      });
      throw new GatewayAuthError(
        'KB_AUTH_IDENTITY_CONFLICT',
        `Provider namespace "${input.providerNamespaceId}" is unknown, disabled, or mismatched for provider "${input.providerId}".`,
      );
    }

    if (input.expectedIssuerOrDirectoryId !== undefined) {
      const canonicalExpected = canonicalizeIssuerOrDirectoryId(
        input.expectedIssuerOrDirectoryId,
      );
      if (canonicalExpected !== instance.issuerOrDirectoryId) {
        onDenial({
          action: 'auth.provider.issuer_mismatch_blocked',
          code: 'KB_AUTH_IDENTITY_CONFLICT',
          targetId: input.providerNamespaceId,
          details: {
            expected: instance.issuerOrDirectoryId,
            received: canonicalExpected,
          },
        });
        throw new GatewayAuthError(
          'KB_AUTH_IDENTITY_CONFLICT',
          `Upstream issuer mismatch on provider "${input.providerId}" (namespace "${input.providerNamespaceId}").`,
        );
      }
    }
    return instance;
  }

  private async activatePasswordlessInvite(
    ctx: {
      readonly invite: InviteRecord;
      readonly input: AccountResolveInput;
      readonly externalId: string;
      readonly canonicalEmail?: string;
      readonly isEmailVerified: boolean;
      readonly canonicalUserHandle?: string;
      readonly isUsernameImmutable: boolean;
      readonly isAuthoritativeGroups: boolean;
      readonly ts: number;
      readonly onDenial: (denial: {
        action: string;
        code: string;
        targetId?: string;
        details?: Record<string, unknown>;
      }) => void;
      readonly onBumpedRevision: (rev: number) => void;
    },
    tx: IDocumentTransaction,
  ): Promise<AccountResolveResult> {
    const {
      users,
      userIdentities,
      invites,
      roles,
      roleBindings,
      projectMemberships,
      policyRevisions,
      pdp,
    } = this.opts;
    const { invite, input } = ctx;

    // 1. Provider namespace allowlist (`S-399.7c`)
    if (
      invite.allowedProviderNamespaces &&
      invite.allowedProviderNamespaces.length > 0 &&
      !invite.allowedProviderNamespaces.includes(input.providerNamespaceId)
    ) {
      ctx.onDenial({
        action: 'auth.invite.provider_not_allowed',
        code: 'KB_AUTH_INVALID_INVITE',
        targetId: invite.inviteId,
        details: { providerNamespaceId: input.providerNamespaceId },
      });
      throw new GatewayAuthError(
        'KB_AUTH_INVALID_INVITE',
        `Invitation cannot be activated via provider namespace "${input.providerNamespaceId}".`,
      );
    }

    // 2. Identity ownership proof (`S-399.7a, b, d`)
    if (invite.email !== '') {
      const requireVerified = invite.requireVerifiedEmail !== false;
      if (ctx.canonicalEmail !== invite.email || (requireVerified && !ctx.isEmailVerified)) {
        ctx.onDenial({
          action: 'auth.invite.unverified_email_denied',
          code: 'KB_AUTH_INVALID_INVITE',
          targetId: invite.inviteId,
        });
        throw new GatewayAuthError(
          'KB_AUTH_INVALID_INVITE',
          'Passwordless invite activation requires a verified matching email claim.',
        );
      }
    } else if (invite.username) {
      if (ctx.canonicalUserHandle !== invite.username || !ctx.isUsernameImmutable) {
        ctx.onDenial({
          action: 'auth.invite.unverified_username_denied',
          code: 'KB_AUTH_INVALID_INVITE',
          targetId: invite.inviteId,
        });
        throw new GatewayAuthError(
          'KB_AUTH_INVALID_INVITE',
          'Username-bound invite activation requires an immutable matching username claim.',
        );
      }
    }

    // 3. Target roles & deferred ceiling + `approvedPermissionsSnapshot` revalidation (`S-399.7e, f`)
    const { orgRoleIds, projectPolicies } = await validateInviteAuthorizationInTx(
      {
        invite,
        tenantId: input.tenantId,
        users,
        roles,
        roleBindings,
        projectMemberships,
        pdp,
        ...(this.opts.projectExists !== undefined
          ? { projectExists: this.opts.projectExists }
          : {}),
        onDenial: ctx.onDenial,
      },
      tx,
    );

    // Ensure invite email isn't already owned by a different active user
    if (invite.email !== '') {
      const existingByEmail = await users.findByEmailTenant(invite.email, input.tenantId, tx);
      if (existingByEmail) {
        ctx.onDenial({
          action: 'auth.invite.email_already_registered',
          code: 'KB_AUTH_IDENTITY_CONFLICT',
          targetId: existingByEmail.userId,
        });
        throw new GatewayAuthError(
          'KB_AUTH_IDENTITY_CONFLICT',
          'An account with the invited email already exists.',
        );
      }
    }

    // 4. Atomic compare-and-set invite consumption (`S-399.10`)
    const consumed = await invites.consumeInvite(invite.inviteId, { tx, now: ctx.ts });
    if (!consumed) {
      throw new GatewayAuthError(
        'KB_AUTH_INVALID_INVITE',
        'Invitation was concurrently consumed, revoked, or expired.',
      );
    }

    // 5. Create User + UserIdentity + org & project RoleBindings
    const newUserId = randomUUID();
    const createdUser = await users.create(
      {
        userId: newUserId,
        tenantId: input.tenantId,
        ...(invite.email !== ''
          ? { email: invite.email }
          : ctx.canonicalEmail !== undefined
            ? { email: ctx.canonicalEmail }
            : {}),
        ...(invite.username !== undefined
          ? { username: invite.username }
          : ctx.canonicalUserHandle !== undefined
            ? { username: ctx.canonicalUserHandle }
            : {}),
        ...(input.identity.displayName !== undefined
          ? { displayName: input.identity.displayName }
          : {}),
        status: 'active',
        isOwner: false,
      },
      { tx },
    );

    const createdIdentity = await userIdentities.create(
      {
        tenantId: input.tenantId,
        userId: newUserId,
        providerNamespaceId: input.providerNamespaceId,
        providerId: input.providerId,
        externalId: ctx.externalId,
        ...(ctx.canonicalEmail !== undefined ? { externalEmail: ctx.canonicalEmail } : {}),
        ...(ctx.canonicalUserHandle !== undefined
          ? { externalUsername: ctx.canonicalUserHandle }
          : {}),
        ...(ctx.isAuthoritativeGroups ? { lastAuthoritativeGroupsAt: ctx.ts } : {}),
      },
      { tx },
    );

    for (const orgRoleId of orgRoleIds) {
      await roleBindings.addBinding(
        {
          tenantId: input.tenantId,
          scopeType: 'organization',
          userId: newUserId,
          roleId: orgRoleId,
          originType: 'manual',
          originRef: `invite:${invite.inviteId}`,
          grantedBy: invite.createdBy,
        },
        { tx, bumpRevision: false },
      );
    }

    for (const policy of projectPolicies) {
      await projectMemberships.setMembership(
        {
          tenantId: input.tenantId,
          projectId: policy.projectId,
          userId: newUserId,
          mode: 'explicit',
          blockIdpSync: policy.roleIds.length === 0,
          updatedBy: invite.createdBy,
        },
        { tx, bumpRevision: false },
      );
      for (const projRoleId of policy.roleIds) {
        await roleBindings.addBinding(
          {
            tenantId: input.tenantId,
            scopeType: 'project',
            projectId: policy.projectId,
            userId: newUserId,
            roleId: projRoleId,
            originType: 'manual',
            originRef: `invite:${invite.inviteId}`,
            grantedBy: invite.createdBy,
          },
          { tx, bumpRevision: false },
        );
      }
    }

    await this.reconcileIdpGroups(
      {
        tenantId: input.tenantId,
        userId: newUserId,
        providerNamespaceId: input.providerNamespaceId,
        identity: input.identity,
        userIdentity: createdIdentity,
        ts: ctx.ts,
      },
      tx,
    );

    if (input.onBeforeCommitTx) {
      await input.onBeforeCommitTx(tx);
    }

    const rev = await policyRevisions.bumpRevision(input.tenantId, {
      tx,
      deferPublish: true,
    });
    ctx.onBumpedRevision(rev);

    return {
      user: createdUser,
      userIdentity: createdIdentity,
      outcome: 'invite-activated',
      policyRevision: rev,
    };
  }

  /**
   * Reconcile `originType: 'idp-sync'` bindings for `(tenantId, userId, providerNamespaceId)`.
   *
   * CRITICAL (`ADR-0063` §4.2, `S-401.7`): Never touches `project_memberships.mode` or
   * `project_memberships.blockIdpSync`, and never touches `originType: 'manual'` or
   * `'system'` bindings (`S-399.5`, `S-399.12`).
   */
  private async reconcileIdpGroups(
    ctx: {
      readonly tenantId: string;
      readonly userId: string;
      readonly providerNamespaceId: string;
      readonly identity: VerifiedIdentity;
      readonly userIdentity: UserIdentityRecord;
      readonly ts: number;
    },
    tx: IDocumentTransaction,
  ): Promise<boolean> {
    const { roles, roleBindings, projectMemberships, idpGroupMappings } = this.opts;

    const nsMappings = await idpGroupMappings.listMappings(ctx.tenantId, {
      providerNamespaceId: ctx.providerNamespaceId,
      tx,
    });
    const nsMappingsById = new Map(nsMappings.map((m) => [m.mappingId, m]));

    const userBindings = await roleBindings.listBindingsForUser(ctx.tenantId, ctx.userId, {
      includeLegacyFallback: false,
      tx,
    });
    const existingSyncBindingsForNs = userBindings.filter(
      (b) => b.originType === 'idp-sync' && nsMappingsById.has(b.originRef),
    );

    const groupsOmittedOrIncomplete =
      ctx.identity.groups === undefined || ctx.identity.groupsComplete === false;

    let mutated = false;

    if (groupsOmittedOrIncomplete) {
      // `S-399.14`: Omitted or incomplete group claims:
      // - `requireFreshClaims: true` mappings deny carry-over immediately on this login!
      // - Standard mappings preserve grants ONLY while `ts < lastAuthoritativeGroupsAt + maxGroupClaimAgeMs`.
      const lastAuthAt = ctx.userIdentity.lastAuthoritativeGroupsAt;
      for (const b of existingSyncBindingsForNs) {
        const mapping = nsMappingsById.get(b.originRef);
        const expiredOrDisabled =
          !mapping ||
          !mapping.enabled ||
          mapping.requireFreshClaims ||
          lastAuthAt === undefined ||
          ctx.ts >= lastAuthAt + mapping.maxGroupClaimAgeMs;
        if (expiredOrDisabled) {
          await roleBindings.removeById(ctx.tenantId, b.bindingId, {
            tx,
            bumpRevision: false,
          });
          mutated = true;
        }
      }
      return mutated;
    }

    // Authoritative `groups: [...]` (`S-399.5`, `S-399.12`–`S-399.14`)
    const assertedGroups = new Set(ctx.identity.groups);
    const desiredMappings = new Map<string, (typeof nsMappings)[number]>();

    for (const mapping of nsMappings) {
      if (!mapping.enabled || mapping.roleId === BUILTIN_ROLE_IDS.SYSTEM_OWNER) {
        continue;
      }
      if (!assertedGroups.has(mapping.externalGroupId)) {
        continue;
      }
      const targetRole = await roles.getRole(ctx.tenantId, mapping.roleId, tx);
      if (!targetRole || targetRole.scope !== mapping.scopeType) {
        continue;
      }
      if (mapping.scopeType === 'project') {
        const projAccess = await projectMemberships.getProjectAccess(
          ctx.tenantId,
          mapping.projectId,
          tx,
        );
        if (projAccess?.deleted === true) {
          continue;
        }
      }
      desiredMappings.set(mapping.mappingId, mapping);
    }

    for (const existing of existingSyncBindingsForNs) {
      const target = desiredMappings.get(existing.originRef);
      if (
        !target ||
        existing.roleId !== target.roleId ||
        existing.projectId !== target.projectId ||
        existing.scopeType !== target.scopeType
      ) {
        await roleBindings.removeById(ctx.tenantId, existing.bindingId, {
          tx,
          bumpRevision: false,
        });
        mutated = true;
      }
    }

    const retainedRefs = new Set(
      existingSyncBindingsForNs
        .filter((b) => {
          const t = desiredMappings.get(b.originRef);
          return (
            t !== undefined &&
            b.roleId === t.roleId &&
            b.projectId === t.projectId &&
            b.scopeType === t.scopeType
          );
        })
        .map((b) => b.originRef),
    );

    for (const [mappingId, mapping] of desiredMappings) {
      if (!retainedRefs.has(mappingId)) {
        await roleBindings.addBinding(
          {
            tenantId: ctx.tenantId,
            scopeType: mapping.scopeType,
            projectId: mapping.projectId,
            userId: ctx.userId,
            roleId: mapping.roleId,
            originType: 'idp-sync',
            originRef: mappingId,
            grantedBy: `idp-sync:${ctx.providerNamespaceId}`,
          },
          { tx, bumpRevision: false },
        );
        mutated = true;
      }
    }

    return mutated;
  }
}
