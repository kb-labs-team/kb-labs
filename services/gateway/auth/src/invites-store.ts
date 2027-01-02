/**
 * @module @kb-labs/gateway-auth/invites-store
 *
 * Document-backed store for activation invites (ADR-0020 Phase 1.4, ADR-0063 §2.2).
 *
 * Supports both legacy password activation invites (`groupId`) and ADR-0063
 * passwordless SSO / multi-project RBAC invites with `authMode`,
 * `allowedProviderNamespaces`, `orgRoleIds`, `projectPolicies`,
 * `approvedPermissionsSnapshot`, `durableInviteDelegation`, and atomic
 * compare-and-set `consumeInvite(...)` (`S-399.1`, `S-399.7`, `S-399.10`).
 */

import { randomBytes, createHash } from 'node:crypto';
import type {
  BaseDocument,
  DocumentFilter,
  IDocumentDatabase,
  IDocumentTransaction,
} from '@kb-labs/core-platform/adapters';
import type { GroupId } from './memberships-store.js';
import { GatewayAuthError } from './rbac-errors.js';
import { BUILTIN_ROLE_IDS } from './roles-store.js';
import type { DocumentWriteTarget } from './tx-runner.js';
import { canonicalizeEmail, canonicalizeUsername } from './users-store.js';

const COLLECTION = 'invites';

export const INVITE_AUTH_MODES = ['any', 'sso-only', 'password'] as const;
export type InviteStatus = 'active' | 'used' | 'revoked';
export type InviteAuthMode = (typeof INVITE_AUTH_MODES)[number];

export function isValidInviteAuthMode(value: unknown): value is InviteAuthMode {
  return (
    typeof value === 'string' &&
    (INVITE_AUTH_MODES as readonly string[]).includes(value)
  );
}

export interface InviteProjectPolicy {
  readonly projectId: string;
  readonly roleIds: string[];
}

export interface NormalizedInviteRoles {
  readonly orgRoleIds: string[];
  readonly projectPolicies: InviteProjectPolicy[];
}

/**
 * Normalize and deduplicate effective org roles and project policies for an invite.
 * Ensures project-only invites (with omitted/empty `orgRoleIds`) consistently resolve
 * implicit `org-admin` (when `groupId === 'tenant-admin'`) or `org-member`.
 */
export function normalizeInviteRoles(input: {
  readonly groupId?: GroupId;
  readonly orgRoleIds?: readonly string[];
  readonly projectPolicies?: ReadonlyArray<{
    readonly projectId: string;
    readonly roleIds: readonly string[];
  }>;
}): NormalizedInviteRoles {
  const dedupedOrgRoles = new Set<string>();
  for (const rawRoleId of input.orgRoleIds ?? []) {
    const roleId = rawRoleId.trim();
    if (roleId !== '') {
      dedupedOrgRoles.add(roleId);
    }
  }
  const orgRoleIds =
    dedupedOrgRoles.size > 0
      ? [...dedupedOrgRoles]
      : [
          input.groupId === 'tenant-admin'
            ? BUILTIN_ROLE_IDS.ORG_ADMIN
            : BUILTIN_ROLE_IDS.ORG_MEMBER,
        ];

  const byProject = new Map<string, Set<string>>();
  for (const policy of input.projectPolicies ?? []) {
    const projectId = policy.projectId.trim();
    if (!projectId) {
      continue;
    }
    const roleSet = byProject.get(projectId) ?? new Set<string>();
    for (const rawRoleId of policy.roleIds ?? []) {
      const roleId = rawRoleId.trim();
      if (roleId !== '') {
        roleSet.add(roleId);
      }
    }
    byProject.set(projectId, roleSet);
  }

  const projectPolicies: InviteProjectPolicy[] = [...byProject.entries()].map(
    ([projectId, roleSet]) => ({
      projectId,
      roleIds: [...roleSet],
    }),
  );

  return { orgRoleIds, projectPolicies };
}

export type InvitePermissionSnapshot = Record<string, string[]>;

/** Canonical snapshot key for an organization role (`C3`, `S-399.7f`). */
export function orgInviteSnapshotKey(roleId: string): string {
  return `org:${roleId}`;
}

/** Canonical snapshot key for a project role (`C3`, `S-399.7f`). */
export function projectInviteSnapshotKey(projectId: string, roleId: string): string {
  return `project:${projectId}:${roleId}`;
}

/**
 * Build the single canonical `approvedPermissionsSnapshot` shared by HTTP invite
 * creation and `AccountResolver` invite activation (`C3`, `S-399.7f`).
 */
export function buildInvitePermissionSnapshot(input: {
  readonly orgRoles?: ReadonlyArray<{ readonly roleId: string; readonly permissions: readonly string[] }>;
  readonly projectRoles?: ReadonlyArray<{
    readonly projectId: string;
    readonly roleId: string;
    readonly permissions: readonly string[];
  }>;
}): InvitePermissionSnapshot {
  const snapshot: InvitePermissionSnapshot = {};
  for (const role of input.orgRoles ?? []) {
    snapshot[orgInviteSnapshotKey(role.roleId)] = [...new Set(role.permissions)].sort();
  }
  for (const role of input.projectRoles ?? []) {
    snapshot[projectInviteSnapshotKey(role.projectId, role.roleId)] = [
      ...new Set(role.permissions),
    ].sort();
  }
  return snapshot;
}

/**
 * Fail closed when an advanced invite (one carrying `orgRoleIds` or `projectPolicies`)
 * is missing a complete canonical `approvedPermissionsSnapshot` (`C3`, `S-399.7f`).
 */
export function assertInviteSnapshotValid(
  invite: Pick<InviteRecord, 'orgRoleIds' | 'projectPolicies' | 'approvedPermissionsSnapshot'> & {
    readonly groupId?: GroupId;
  },
): void {
  const isAdvanced =
    (invite.orgRoleIds !== undefined && invite.orgRoleIds.length > 0) ||
    (invite.projectPolicies !== undefined && invite.projectPolicies.length > 0);
  if (!isAdvanced) {
    return;
  }
  const { orgRoleIds, projectPolicies } = normalizeInviteRoles(invite);

  const snapshot = invite.approvedPermissionsSnapshot;
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    throw new GatewayAuthError(
      'KB_AUTH_PRIVILEGE_ESCALATION',
      'Advanced invitation is missing required approvedPermissionsSnapshot.',
      { details: { reason: 'missing_snapshot' } },
    );
  }

  const missingKeys: string[] = [];
  for (const roleId of orgRoleIds) {
    const key = orgInviteSnapshotKey(roleId);
    if (!Array.isArray(snapshot[key])) {
      missingKeys.push(key);
    }
  }
  for (const policy of projectPolicies) {
    for (const roleId of policy.roleIds) {
      const key = projectInviteSnapshotKey(policy.projectId, roleId);
      if (!Array.isArray(snapshot[key])) {
        missingKeys.push(key);
      }
    }
  }

  if (missingKeys.length > 0) {
    throw new GatewayAuthError(
      'KB_AUTH_PRIVILEGE_ESCALATION',
      `Invitation approvedPermissionsSnapshot is incomplete (missing keys: ${missingKeys.join(', ')}).`,
      { details: { reason: 'incomplete_snapshot', missingKeys: missingKeys.join(',') } },
    );
  }
}

export interface InviteRecord {
  inviteId: string;
  email: string;
  username?: string;
  tenantId: string;
  groupId: GroupId;
  status: InviteStatus;
  authMode: InviteAuthMode;
  requireVerifiedEmail?: boolean;
  allowedProviderNamespaces?: string[];
  orgRoleIds?: string[];
  projectPolicies?: InviteProjectPolicy[];
  approvedPermissionsSnapshot?: InvitePermissionSnapshot;
  durableInviteDelegation?: boolean;
  consumedAt?: number;
  revokedAt?: number;
  createdBy: string;
  createdAt: number;
  expiresAt: number;
  updatedAt?: number;
}

interface InviteDoc extends BaseDocument {
  inviteId: string;
  email: string;
  username?: string;
  tenantId: string;
  groupId: GroupId;
  status: InviteStatus;
  authMode: InviteAuthMode;
  requireVerifiedEmail?: boolean;
  allowedProviderNamespaces?: string[];
  orgRoleIds?: string[];
  projectPolicies?: InviteProjectPolicy[];
  approvedPermissionsSnapshot?: Record<string, string[]>;
  durableInviteDelegation?: boolean;
  consumedAt?: number;
  revokedAt?: number;
  createdBy: string;
  expiresAt: number;
  tokenHash: string;
}

export interface CreateInviteInput {
  email?: string;
  username?: string;
  tenantId: string;
  groupId?: GroupId;
  authMode: InviteAuthMode;
  requireVerifiedEmail?: boolean;
  allowedProviderNamespaces?: readonly string[];
  orgRoleIds?: readonly string[];
  projectPolicies?: ReadonlyArray<{
    readonly projectId: string;
    readonly roleIds: readonly string[];
  }>;
  approvedPermissionsSnapshot?: Readonly<Record<string, readonly string[]>>;
  durableInviteDelegation?: boolean;
  createdBy: string;
  ttlMs: number;
}

export interface InviteEligibilityContext {
  readonly passwordEnabled: boolean;
  readonly providerNamespaceId?: string;
  readonly activeExternalProviderNamespaces?: ReadonlySet<string>;
}

/**
 * Shared invite mode & provider eligibility check used at BOTH inspection
 * (`POST /auth/invites/inspect`, `start-sso`) AND transactional consumption
 * (`AccountResolver`, `UserAuthService.activate`, `S-507.13`).
 */
export function assertInviteEligibleForMode(
  invite: Pick<InviteRecord, 'inviteId' | 'authMode' | 'allowedProviderNamespaces'>,
  requestedMode: 'password' | 'sso',
  context: InviteEligibilityContext,
): void {
  if (!isValidInviteAuthMode(invite.authMode)) {
    throw new GatewayAuthError(
      'KB_AUTH_INVALID_INVITE',
      `Invitation "${invite.inviteId}" has invalid authMode.`,
      { details: { reason: 'invalid_auth_mode' } },
    );
  }

  if (requestedMode === 'password') {
    if (invite.authMode === 'sso-only') {
      throw new GatewayAuthError(
        'KB_AUTH_INVALID_INVITE',
        'Invitation requires SSO activation and cannot be completed with a password.',
        { details: { reason: 'mode_mismatch' } },
      );
    }
    if (!context.passwordEnabled) {
      throw new GatewayAuthError(
        'KB_AUTH_INVALID_INVITE',
        'Password sign-in is disabled; this invitation cannot be activated with a password.',
        { details: { reason: 'password_disabled' } },
      );
    }
    return;
  }

  // requestedMode === 'sso'
  if (invite.authMode === 'password') {
    throw new GatewayAuthError(
      'KB_AUTH_INVALID_INVITE',
      'Invitation requires password activation and cannot be completed via SSO.',
      { details: { reason: 'mode_mismatch' } },
    );
  }
  const ns = context.providerNamespaceId;
  if (!ns) {
    throw new GatewayAuthError(
      'KB_AUTH_INVALID_INVITE',
      'An external SSO provider namespace is required for SSO invite activation.',
      { details: { reason: 'provider_not_allowed' } },
    );
  }
  if (
    invite.allowedProviderNamespaces &&
    invite.allowedProviderNamespaces.length > 0 &&
    !invite.allowedProviderNamespaces.includes(ns)
  ) {
    throw new GatewayAuthError(
      'KB_AUTH_INVALID_INVITE',
      `Invitation cannot be activated via provider namespace "${ns}".`,
      { details: { reason: 'provider_not_allowed' } },
    );
  }
  if (
    context.activeExternalProviderNamespaces &&
    !context.activeExternalProviderNamespaces.has(ns)
  ) {
    throw new GatewayAuthError(
      'KB_AUTH_INVALID_INVITE',
      `Selected SSO provider namespace "${ns}" is not active.`,
      { details: { reason: 'provider_unavailable' } },
    );
  }
}

export interface CreateInviteResult {
  inviteId: string;
  activationToken: string;
  expiresAt: number;
}

const TOKEN_BYTES = 32;

const generateToken = (): string => randomBytes(TOKEN_BYTES).toString('base64url');

const hashToken = (plain: string): string =>
  createHash('sha256').update(plain).digest('hex');

const generateInviteId = (): string => randomBytes(16).toString('base64url');

const docToInvite = (doc: InviteDoc): InviteRecord => ({
  inviteId: doc.inviteId,
  email: doc.email,
  ...(doc.username !== undefined ? { username: doc.username } : {}),
  tenantId: doc.tenantId,
  groupId: doc.groupId,
  status: doc.status,
  authMode: doc.authMode,
  ...(doc.requireVerifiedEmail !== undefined
    ? { requireVerifiedEmail: doc.requireVerifiedEmail }
    : {}),
  ...(doc.allowedProviderNamespaces !== undefined
    ? { allowedProviderNamespaces: [...doc.allowedProviderNamespaces] }
    : {}),
  ...(doc.orgRoleIds !== undefined ? { orgRoleIds: [...doc.orgRoleIds] } : {}),
  ...(doc.projectPolicies !== undefined
    ? {
        projectPolicies: doc.projectPolicies.map((p) => ({
          projectId: p.projectId,
          roleIds: [...p.roleIds],
        })),
      }
    : {}),
  ...(doc.approvedPermissionsSnapshot !== undefined
    ? {
        approvedPermissionsSnapshot: Object.fromEntries(
          Object.entries(doc.approvedPermissionsSnapshot).map(([k, v]) => [k, [...v]]),
        ),
      }
    : {}),
  ...(doc.durableInviteDelegation !== undefined
    ? { durableInviteDelegation: doc.durableInviteDelegation }
    : {}),
  ...(doc.consumedAt !== undefined ? { consumedAt: doc.consumedAt } : {}),
  ...(doc.revokedAt !== undefined ? { revokedAt: doc.revokedAt } : {}),
  createdBy: doc.createdBy,
  expiresAt: doc.expiresAt,
  createdAt: doc.createdAt,
  updatedAt: doc.updatedAt,
});

export class InvitesStore {
  private initialised: Promise<void> | null = null;

  constructor(
    private readonly docs: IDocumentDatabase,
    private readonly now: () => number = Date.now,
  ) {}

  async ensureSchema(): Promise<void> {
    if (!this.initialised) {
      const pending = (async () => {
        await this.docs.ensureCollection(COLLECTION, {
          indexes: [
            { path: 'inviteId', unique: true },
            { path: 'tokenHash', unique: true },
            { path: ['tenantId', 'email', 'status'] },
            { path: ['tenantId', 'username', 'status'] },
            { path: 'expiresAt', ttl: 0 },
          ],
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

  async createInvite(
    input: CreateInviteInput,
    options: { tx?: IDocumentTransaction } = {},
  ): Promise<CreateInviteResult> {
    if (!options.tx) {
      await this.ensureSchema();
    }
    assertInviteExcludesSystemOwner(input);
    if (!isValidInviteAuthMode(input.authMode)) {
      throw new GatewayAuthError(
        'KB_RUNTIME_INPUT_INVALID',
        `invites-store: explicit valid authMode ('password' | 'sso-only' | 'any') is required; got "${String(input.authMode)}".`,
        { details: { field: 'authMode' } },
      );
    }

    const email = input.email !== undefined ? canonicalizeEmail(input.email) : '';
    const username =
      input.username !== undefined && input.username.trim() !== ''
        ? canonicalizeUsername(input.username)
        : undefined;
    if (email === '' && username === undefined) {
      throw new GatewayAuthError(
        'KB_RUNTIME_INPUT_INVALID',
        'invites-store: either email or username is required.',
        { details: { field: 'email' } },
      );
    }

    const store = this.target(options.tx);
    const ts = this.now();

    if (email !== '') {
      const [existingActive] = await store.find<InviteDoc>(
        COLLECTION,
        {
          $and: [
            { tenantId: { $eq: input.tenantId } },
            { email: { $eq: email } },
            { status: { $eq: 'active' as InviteStatus } },
            { expiresAt: { $gt: ts } },
          ],
        },
        { limit: 1 },
      );
      if (existingActive) {
        throw new GatewayAuthError(
          'KB_UPDATE_CONFLICT',
          `invites-store: an active invite already exists for email=${email} tenantId=${input.tenantId}; revoke it before issuing a new one`,
          {
            details: { field: 'email', tenantId: input.tenantId },
            hint: 'Revoke the existing active invite before issuing a new one.',
          },
        );
      }
    }

    if (username !== undefined) {
      const [existingUsernameInvite] = await store.find<InviteDoc>(
        COLLECTION,
        {
          $and: [
            { tenantId: { $eq: input.tenantId } },
            { username: { $eq: username } },
            { status: { $eq: 'active' as InviteStatus } },
            { expiresAt: { $gt: ts } },
          ],
        },
        { limit: 1 },
      );
      if (existingUsernameInvite) {
        throw new GatewayAuthError(
          'KB_UPDATE_CONFLICT',
          `invites-store: an active invite already exists for username=${username} tenantId=${input.tenantId}; revoke it before issuing a new one`,
          {
            details: { field: 'username', tenantId: input.tenantId },
            hint: 'Revoke the existing active invite before issuing a new one.',
          },
        );
      }
    }

    const inviteId = generateInviteId();
    const activationToken = generateToken();
    const tokenHash = hashToken(activationToken);
    const expiresAt = ts + input.ttlMs;
    const groupId: GroupId =
      input.groupId ??
      (input.orgRoleIds?.includes(BUILTIN_ROLE_IDS.ORG_ADMIN)
        ? 'tenant-admin'
        : 'tenant-member');

    await store.insertOne<InviteDoc>(COLLECTION, {
      inviteId,
      email,
      ...(username !== undefined ? { username } : {}),
      tenantId: input.tenantId,
      groupId,
      status: 'active',
      authMode: input.authMode,
      ...(input.requireVerifiedEmail !== undefined
        ? { requireVerifiedEmail: input.requireVerifiedEmail }
        : {}),
      ...(input.allowedProviderNamespaces !== undefined
        ? { allowedProviderNamespaces: [...input.allowedProviderNamespaces] }
        : {}),
      ...(input.orgRoleIds !== undefined ? { orgRoleIds: [...input.orgRoleIds] } : {}),
      ...(input.projectPolicies !== undefined
        ? {
            projectPolicies: input.projectPolicies.map((p) => ({
              projectId: p.projectId,
              roleIds: [...p.roleIds],
            })),
          }
        : {}),
      ...(input.approvedPermissionsSnapshot !== undefined
        ? {
            approvedPermissionsSnapshot: Object.fromEntries(
              Object.entries(input.approvedPermissionsSnapshot).map(([k, v]) => [k, [...v]]),
            ),
          }
        : {}),
      ...(input.durableInviteDelegation !== undefined
        ? { durableInviteDelegation: input.durableInviteDelegation }
        : {}),
      createdBy: input.createdBy,
      expiresAt,
      tokenHash,
    });

    return { inviteId, activationToken, expiresAt };
  }

  async findById(inviteId: string, tx?: IDocumentTransaction): Promise<InviteRecord | null> {
    if (!tx) {
      await this.ensureSchema();
    }
    const store = this.target(tx);
    const [doc] = await store.find<InviteDoc>(
      COLLECTION,
      { inviteId: { $eq: inviteId } },
      { limit: 1 },
    );
    return doc ? docToInvite(doc) : null;
  }

  async findByToken(
    plainToken: string,
    tx?: IDocumentTransaction,
  ): Promise<
    | { kind: 'not_found' }
    | { kind: 'invalid' }
    | { kind: 'ok'; invite: InviteRecord }
  > {
    if (!tx) {
      await this.ensureSchema();
    }
    const store = this.target(tx);
    const tokenHash = hashToken(plainToken);
    const [doc] = await store.find<InviteDoc>(
      COLLECTION,
      { tokenHash: { $eq: tokenHash } },
      { limit: 1 },
    );
    if (!doc) {
      return { kind: 'not_found' };
    }
    if (doc.status !== 'active' || doc.expiresAt <= this.now()) {
      return { kind: 'invalid' };
    }
    return { kind: 'ok', invite: docToInvite(doc) };
  }

  /**
   * Look up a pending, unexpired (`CD-9`), unrevoked invite matching `email` or `username`
   * within `tenantId` for passwordless SSO invite activation (`S-399.1`, `S-399.7`).
   */
  async findActiveForIdentity(
    input: {
      readonly tenantId: string;
      readonly email?: string;
      readonly username?: string;
    },
    tx?: IDocumentTransaction,
  ): Promise<InviteRecord | null> {
    if (!tx) {
      await this.ensureSchema();
    }
    const store = this.target(tx);
    const ts = this.now();
    const email = input.email ? canonicalizeEmail(input.email) : '';
    const username = input.username ? canonicalizeUsername(input.username) : '';

    const identityMatchers: DocumentFilter<InviteDoc>[] = [];
    if (email !== '') {
      identityMatchers.push({ email: { $eq: email } });
    }
    if (username !== '') {
      identityMatchers.push({ username: { $eq: username } });
    }
    if (identityMatchers.length === 0) {
      return null;
    }

    const [doc] = await store.find<InviteDoc>(
      COLLECTION,
      {
        $and: [
          { tenantId: { $eq: input.tenantId } },
          { status: { $eq: 'active' as InviteStatus } },
          { expiresAt: { $gt: ts } },
          identityMatchers.length === 1 ? identityMatchers[0]! : { $or: identityMatchers },
        ],
      },
      { limit: 1 },
    );
    return doc ? docToInvite(doc) : null;
  }

  /**
   * Atomically compare-and-set an `active` unexpired invite to `used`, recording `consumedAt`
   * and returning the consumed `InviteRecord` (`null` if already consumed, revoked, or expired).
   */
  async consumeInvite(
    inviteId: string,
    options: { tx?: IDocumentTransaction; now?: number } = {},
  ): Promise<InviteRecord | null> {
    if (!options.tx) {
      await this.ensureSchema();
    }
    const store = this.target(options.tx);
    const ts = options.now ?? this.now();
    const updated = await store.updateOne<InviteDoc>(
      COLLECTION,
      {
        $and: [
          { inviteId: { $eq: inviteId } },
          { status: { $eq: 'active' as InviteStatus } },
          { expiresAt: { $gt: ts } },
        ],
      },
      {
        $set: {
          status: 'used',
          consumedAt: ts,
        },
      },
    );
    return updated ? docToInvite(updated) : null;
  }

  async consume(
    inviteId: string,
    options: { tx?: IDocumentTransaction; now?: number } = {},
  ): Promise<boolean> {
    const consumed = await this.consumeInvite(inviteId, options);
    return consumed !== null;
  }

  async revoke(
    inviteId: string,
    options: { tx?: IDocumentTransaction } = {},
  ): Promise<boolean> {
    if (!options.tx) {
      await this.ensureSchema();
    }
    const store = this.target(options.tx);
    const ts = this.now();
    const updated = await store.updateOne<InviteDoc>(
      COLLECTION,
      {
        $and: [
          { inviteId: { $eq: inviteId } },
          { status: { $eq: 'active' as InviteStatus } },
        ],
      },
      {
        $set: {
          status: 'revoked',
          revokedAt: ts,
        },
      },
    );
    return updated !== null;
  }

  async listByTenant(tenantId: string, tx?: IDocumentTransaction): Promise<InviteRecord[]> {
    if (!tx) {
      await this.ensureSchema();
    }
    const store = this.target(tx);
    const docs = await store.find<InviteDoc>(
      COLLECTION,
      { tenantId: { $eq: tenantId } },
    );
    return docs.map(docToInvite);
  }
}

function assertInviteExcludesSystemOwner(input: CreateInviteInput): void {
  if (input.orgRoleIds?.includes(BUILTIN_ROLE_IDS.SYSTEM_OWNER)) {
    throw new GatewayAuthError(
      'KB_AUTH_PRIVILEGE_ESCALATION',
      'Invitations may never grant system:owner.',
    );
  }
  for (const policy of input.projectPolicies ?? []) {
    if (policy.roleIds.includes(BUILTIN_ROLE_IDS.SYSTEM_OWNER)) {
      throw new GatewayAuthError(
        'KB_AUTH_PRIVILEGE_ESCALATION',
        'Invitations may never grant system:owner.',
      );
    }
  }
}
