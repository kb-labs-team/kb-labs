/**
 * @module @kb-labs/gateway-auth/registry-author-service
 *
 * Orchestration layer for public Hub publisher accounts (`S-026.8`, `S-026.9`,
 * P0.5). Manages isolated `registry-author` accounts backed by scoped
 * `registry:publish` PATs, globally unique reserved handles (`author_handles`),
 * and 8 single-use recovery codes (no SMTP/email in iteration 1).
 *
 * Security invariants:
 * - Global handle uniqueness across ALL tenants via `AuthorHandlesStore`
 *   unique index reserved inside the signup transaction.
 * - Strictly isolated from platform Owner accounts (`user.isOwner === true`
 *   rejected on recovery and login).
 * - Atomic recovery inside `runInDocumentTransaction` + per-handle async mutex:
 *   consumes 1 code, revokes ALL remaining codes, updates password, revokes ALL
 *   sessions, revokes ALL prior PATs, mints fresh scoped PAT, issues 8 fresh
 *   recovery codes, and appends audit record.
 * - Atomic login fencing: password bcrypt verification completes before the
 *   write tx, then inside `runInDocumentTransaction` we re-check active status,
 *   `!isOwner`, `registry-author` role binding, AND `liveCred.hash === observedHash`
 *   before minting the PAT and appending the audit event.
 * - Constant-time dummy bcrypt check on missing/disabled/unauthorized accounts.
 * - Never includes secrets, passwords, PAT values, or recovery codes in audit
 *   records or error messages.
 */

import { randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { PERMISSIONS } from '@kb-labs/core-contracts';
import type { IDocumentDatabase, IDocumentTransaction } from '@kb-labs/core-platform/adapters';
import {
  canonicalizeAuthorHandle,
  isReservedAuthorHandle,
  validateAuthorHandle,
} from './author-handle.js';
import { AuthorHandlesStore } from './author-handles-store.js';
import type { AuthorRecoveryCodesStore } from './author-recovery-codes-store.js';
import type { ApiTokensStore } from './api-tokens-store.js';
import type { CredentialsStore } from './credentials-store.js';
import type { PasswordPolicy } from './password-policy.js';
import type { PolicyRevisionsStore } from './policy-revisions-store.js';
import type { RoleBindingsStore } from './role-bindings-store.js';
import { BUILTIN_ROLE_IDS, type RolesStore } from './roles-store.js';
import type { SecurityAuditStore } from './security-audit-store.js';
import type { SessionsStore } from './sessions-store.js';
import { isUniqueIndexConflict } from './store-errors.js';
import { runInDocumentTransaction } from './tx-runner.js';
import type { UsersStore } from './users-store.js';

export const DEFAULT_AUTHOR_PAT_TTL_MS = 90 * 24 * 60 * 60 * 1000;

export type RegistryAuthorErrorCode =
  | 'invalid_handle'
  | 'reserved_handle'
  | 'weak_password'
  | 'handle_taken'
  | 'invalid_credentials'
  | 'recovery_invalid';

export class RegistryAuthorError extends Error {
  public override readonly name = 'RegistryAuthorError';
  constructor(
    public readonly code: RegistryAuthorErrorCode,
    message: string,
    public readonly reason?: string,
  ) {
    super(message);
  }
}

export interface RegistryAuthorServiceOptions {
  docs: IDocumentDatabase;
  users: UsersStore;
  credentials: CredentialsStore;
  roles: RolesStore;
  roleBindings: RoleBindingsStore;
  sessions: SessionsStore;
  apiTokens: ApiTokensStore;
  authorRecoveryCodes: AuthorRecoveryCodesStore;
  /** Optional globally unique handle reservation store (defaults to `new AuthorHandlesStore(docs)`). */
  authorHandles?: AuthorHandlesStore;
  passwordPolicy: PasswordPolicy;
  bcryptCost: number;
  policyRevisions?: PolicyRevisionsStore;
  securityAudit?: SecurityAuditStore;
  patTtlMs?: number;
  now?: () => number;
}

export interface RegistryAuthorSignupInput {
  handle: string;
  password: string;
  tenantId: string;
  tokenName?: string;
}

export interface RegistryAuthorRecoverInput {
  handle: string;
  recoveryCode: string;
  newPassword: string;
  tenantId: string;
  tokenName?: string;
}

export interface RegistryAuthorLoginInput {
  handle: string;
  password: string;
  tenantId: string;
  tokenName?: string;
}

export interface RegistryAuthorIssuedToken {
  userId: string;
  tenantId: string;
  handle: string;
  token: string;
  tokenId: string;
  expiresAt?: number;
  scopes: string[];
}

export interface RegistryAuthorSignupResult extends RegistryAuthorIssuedToken {
  recoveryCodes: string[];
}

export type RegistryAuthorRecoverResult = RegistryAuthorSignupResult;

export interface RegistryAuthorService {
  signup(input: RegistryAuthorSignupInput): Promise<RegistryAuthorSignupResult>;
  recover(input: RegistryAuthorRecoverInput): Promise<RegistryAuthorRecoverResult>;
  login(input: RegistryAuthorLoginInput): Promise<RegistryAuthorIssuedToken>;
}

const REGISTRY_AUTHOR_SCOPES = [PERMISSIONS.REGISTRY_PUBLISH] as const;
const INVALID_CREDENTIALS_MSG = 'Invalid author handle or password.';
const INVALID_RECOVERY_MSG = 'Invalid or already consumed recovery code.';

export function createRegistryAuthorService(
  opts: RegistryAuthorServiceOptions,
): RegistryAuthorService {
  const patTtlMs = opts.patTtlMs ?? DEFAULT_AUTHOR_PAT_TTL_MS;
  const authorHandles = opts.authorHandles ?? new AuthorHandlesStore(opts.docs, opts.now);
  const dummyHashPromise = bcrypt.hash('dummy-hub-author-timing-guard', opts.bcryptCost);
  const handleLocks = new Map<string, Promise<void>>();

  const withHandleLock = async <T>(
    canonicalHandle: string,
    fn: () => Promise<T>,
  ): Promise<T> => {
    const previous = handleLocks.get(canonicalHandle) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const queued = previous.then(() => current);
    handleLocks.set(canonicalHandle, queued);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (handleLocks.get(canonicalHandle) === queued) {
        handleLocks.delete(canonicalHandle);
      }
    }
  };

  const ensureSchemas = (): Array<() => Promise<void>> => {
    const list: Array<() => Promise<void>> = [
      () => opts.users.ensureSchema(),
      () => opts.credentials.ensureSchema(),
      () => opts.roles.ensureSchema(),
      () => opts.roleBindings.ensureSchema(),
      () => opts.sessions.ensureSchema(),
      () => opts.apiTokens.ensureSchema(),
      () => opts.authorRecoveryCodes.ensureSchema(),
      () => authorHandles.ensureSchema(),
    ];
    if (opts.policyRevisions) {
      list.push(() => opts.policyRevisions!.ensureSchema());
    }
    if (opts.securityAudit) {
      list.push(() => opts.securityAudit!.ensureSchema());
    }
    return list;
  };

  const validateHandleOrThrow = (rawHandle: string): string => {
    const canonical = canonicalizeAuthorHandle(rawHandle ?? '');
    if (isReservedAuthorHandle(canonical)) {
      throw new RegistryAuthorError(
        'reserved_handle',
        `Author handle "${canonical}" is reserved.`,
      );
    }
    const err = validateAuthorHandle(canonical);
    if (err) {
      throw new RegistryAuthorError('invalid_handle', err);
    }
    return canonical;
  };

  const validatePasswordOrThrow = async (password: string): Promise<void> => {
    const result = await opts.passwordPolicy.validate(password);
    if (!result.ok) {
      throw new RegistryAuthorError(
        'weak_password',
        `Password does not meet policy requirements${result.reason ? ` (${result.reason})` : ''}.`,
        result.reason,
      );
    }
  };

  const hasRegistryAuthorRole = async (
    userId: string,
    tenantId: string,
    tx?: IDocumentTransaction,
  ): Promise<boolean> => {
    const bindings = await opts.roleBindings.listBindingsForUser(tenantId, userId, {
      scopeType: 'organization',
      ...(tx ? { tx } : {}),
    });
    return bindings.some(
      (b) =>
        b.tenantId === tenantId &&
        b.scopeType === 'organization' &&
        b.roleId === BUILTIN_ROLE_IDS.REGISTRY_AUTHOR,
    );
  };

  const signup = async (input: RegistryAuthorSignupInput): Promise<RegistryAuthorSignupResult> => {
    const handle = validateHandleOrThrow(input.handle);
    await validatePasswordOrThrow(input.password);
    const hash = await bcrypt.hash(input.password, opts.bcryptCost);
    await opts.roles.ensureBuiltInRoles(input.tenantId);

    const userId = randomUUID();
    const tokenName = input.tokenName?.trim() || 'hub-cli-signup';

    let issuedToken!: { token: string; tokenId: string; expiresAt?: number };
    let recoveryCodes: string[] = [];
    let bumpedRevision: number | undefined;

    await withHandleLock(handle, async () => {
      await runInDocumentTransaction(opts.docs, ensureSchemas(), async (tx) => {
        // Reserve canonical handle globally across ALL tenants inside the transaction.
        const reserved = await authorHandles.findByHandle(handle, tx);
        if (reserved) {
          throw new RegistryAuthorError(
            'handle_taken',
            `Author handle "${handle}" is already registered.`,
          );
        }
        try {
          await authorHandles.reserve({ handle, userId, tenantId: input.tenantId }, { tx });
        } catch (err) {
          if (isUniqueIndexConflict(err)) {
            throw new RegistryAuthorError(
              'handle_taken',
              `Author handle "${handle}" is already registered.`,
            );
          }
          throw err;
        }

        const existing = await opts.users.findByUsernameTenant(handle, input.tenantId, tx);
        if (existing) {
          throw new RegistryAuthorError(
            'handle_taken',
            `Author handle "${handle}" is already registered.`,
          );
        }

        try {
          await opts.users.create(
            {
              userId,
              tenantId: input.tenantId,
              username: handle,
              status: 'active',
            },
            { tx },
          );
        } catch (err) {
          if (isUniqueIndexConflict(err)) {
            throw new RegistryAuthorError(
              'handle_taken',
              `Author handle "${handle}" is already registered.`,
            );
          }
          throw err;
        }

        await opts.credentials.setCredential(
          {
            userId,
            providerId: 'email-password',
            hash,
          },
          { tx },
        );

        await opts.roleBindings.addBinding(
          {
            tenantId: input.tenantId,
            scopeType: 'organization',
            userId,
            roleId: BUILTIN_ROLE_IDS.REGISTRY_AUTHOR,
            originType: 'manual',
            originRef: 'public-signup',
            grantedBy: userId,
          },
          { tx, bumpRevision: false },
        );

        const pat = await opts.apiTokens.create(
          {
            userId,
            tenantId: input.tenantId,
            name: tokenName,
            ttlMs: patTtlMs,
            allowedPermissions: [...REGISTRY_AUTHOR_SCOPES],
          },
          { tx },
        );
        issuedToken = {
          token: pat.token,
          tokenId: pat.record.tokenId,
          ...(pat.record.expiresAt !== undefined ? { expiresAt: pat.record.expiresAt } : {}),
        };

        const recoverySet = await opts.authorRecoveryCodes.issueSetForUser(
          { userId, tenantId: input.tenantId },
          { tx },
        );
        recoveryCodes = recoverySet.codes;

        if (opts.policyRevisions) {
          bumpedRevision = await opts.policyRevisions.bumpRevision(input.tenantId, {
            tx,
            deferPublish: true,
          });
        }

        if (opts.securityAudit) {
          await opts.securityAudit.append(
            {
              tenantId: input.tenantId,
              action: 'auth.registry_author.signup',
              actorId: userId,
              targetId: userId,
              outcome: 'allow',
              details: { handle, tokenId: pat.record.tokenId, roleId: BUILTIN_ROLE_IDS.REGISTRY_AUTHOR },
            },
            { tx },
          );
        }
      });
    });

    if (bumpedRevision !== undefined && opts.policyRevisions) {
      await opts.policyRevisions.publishRevisionUpdate(input.tenantId, bumpedRevision);
    }

    return {
      userId,
      tenantId: input.tenantId,
      handle,
      token: issuedToken.token,
      tokenId: issuedToken.tokenId,
      ...(issuedToken.expiresAt !== undefined ? { expiresAt: issuedToken.expiresAt } : {}),
      scopes: [...REGISTRY_AUTHOR_SCOPES],
      recoveryCodes,
    };
  };

  const recover = async (input: RegistryAuthorRecoverInput): Promise<RegistryAuthorRecoverResult> => {
    const handle = canonicalizeAuthorHandle(input.handle ?? '');
    const rawCode = typeof input.recoveryCode === 'string' ? input.recoveryCode.trim() : '';
    if (!handle || !rawCode) {
      throw new RegistryAuthorError('recovery_invalid', INVALID_RECOVERY_MSG);
    }

    // Validate password policy BEFORE opening any tx so weak passwords never burn a recovery code.
    await validatePasswordOrThrow(input.newPassword);
    const newHash = await bcrypt.hash(input.newPassword, opts.bcryptCost);
    const tokenName = input.tokenName?.trim() || 'hub-cli-recovered';

    let userId = '';
    let issuedToken!: { token: string; tokenId: string; expiresAt?: number };
    let recoveryCodes: string[] = [];
    let bumpedRevision: number | undefined;

    await withHandleLock(handle, async () => {
      await runInDocumentTransaction(opts.docs, ensureSchemas(), async (tx) => {
        const user = await opts.users.findByUsernameTenant(handle, input.tenantId, tx);
        if (!user || user.status !== 'active' || user.isOwner === true) {
          throw new RegistryAuthorError('recovery_invalid', INVALID_RECOVERY_MSG);
        }

        const consumed = await opts.authorRecoveryCodes.consumeCodeForUser(
          { userId: user.userId, tenantId: input.tenantId, rawCode },
          { tx },
        );
        if (!consumed) {
          throw new RegistryAuthorError('recovery_invalid', INVALID_RECOVERY_MSG);
        }

        // Revoke ALL remaining old recovery codes, ALL prior sessions, and ALL prior PATs atomically.
        await opts.authorRecoveryCodes.revokeAllForUser(user.userId, { tx });
        await opts.credentials.setCredential(
          { userId: user.userId, providerId: 'email-password', hash: newHash },
          { tx },
        );
        await opts.sessions.revokeAllUserSessionsInTx(user.userId, tx);
        await opts.apiTokens.revokeAllForUser(user.userId, { tx });

        const pat = await opts.apiTokens.create(
          {
            userId: user.userId,
            tenantId: input.tenantId,
            name: tokenName,
            ttlMs: patTtlMs,
            allowedPermissions: [...REGISTRY_AUTHOR_SCOPES],
          },
          { tx },
        );
        issuedToken = {
          token: pat.token,
          tokenId: pat.record.tokenId,
          ...(pat.record.expiresAt !== undefined ? { expiresAt: pat.record.expiresAt } : {}),
        };

        const recoverySet = await opts.authorRecoveryCodes.issueSetForUser(
          { userId: user.userId, tenantId: input.tenantId },
          { tx },
        );
        recoveryCodes = recoverySet.codes;
        userId = user.userId;

        if (opts.policyRevisions) {
          bumpedRevision = await opts.policyRevisions.bumpRevision(input.tenantId, {
            tx,
            deferPublish: true,
          });
        }

        if (opts.securityAudit) {
          await opts.securityAudit.append(
            {
              tenantId: input.tenantId,
              action: 'auth.registry_author.recovered',
              actorId: user.userId,
              targetId: user.userId,
              outcome: 'allow',
              details: { handle, tokenId: pat.record.tokenId },
            },
            { tx },
          );
        }
      });
    });

    if (bumpedRevision !== undefined && opts.policyRevisions) {
      await opts.policyRevisions.publishRevisionUpdate(input.tenantId, bumpedRevision);
    }

    return {
      userId,
      tenantId: input.tenantId,
      handle,
      token: issuedToken.token,
      tokenId: issuedToken.tokenId,
      ...(issuedToken.expiresAt !== undefined ? { expiresAt: issuedToken.expiresAt } : {}),
      scopes: [...REGISTRY_AUTHOR_SCOPES],
      recoveryCodes,
    };
  };

  const login = async (input: RegistryAuthorLoginInput): Promise<RegistryAuthorIssuedToken> => {
    const handle = canonicalizeAuthorHandle(input.handle ?? '');
    const password = typeof input.password === 'string' ? input.password : '';
    const dummyHash = await dummyHashPromise;

    if (!handle || !password) {
      await bcrypt.compare('x', dummyHash);
      throw new RegistryAuthorError('invalid_credentials', INVALID_CREDENTIALS_MSG);
    }

    const user = await opts.users.findByUsernameTenant(handle, input.tenantId);
    if (!user || user.status !== 'active' || user.isOwner === true) {
      await bcrypt.compare(password, dummyHash);
      throw new RegistryAuthorError('invalid_credentials', INVALID_CREDENTIALS_MSG);
    }

    const isAuthor = await hasRegistryAuthorRole(user.userId, input.tenantId);
    if (!isAuthor) {
      await bcrypt.compare(password, dummyHash);
      throw new RegistryAuthorError('invalid_credentials', INVALID_CREDENTIALS_MSG);
    }

    const cred = await opts.credentials.getCredential(user.userId, 'email-password');
    if (!cred) {
      await bcrypt.compare(password, dummyHash);
      throw new RegistryAuthorError('invalid_credentials', INVALID_CREDENTIALS_MSG);
    }

    const observedHash = cred.hash;
    const ok = await bcrypt.compare(password, observedHash);
    if (!ok) {
      throw new RegistryAuthorError('invalid_credentials', INVALID_CREDENTIALS_MSG);
    }

    // Fence PAT issuance inside a transaction against concurrent password rotation/recovery,
    // account deactivation, or role revocation, and persist audit in the same commit.
    let issuedToken!: { token: string; tokenId: string; expiresAt?: number };
    await withHandleLock(handle, async () => {
      await runInDocumentTransaction(opts.docs, ensureSchemas(), async (tx) => {
        const liveUser = await opts.users.findByUsernameTenant(handle, input.tenantId, tx);
        if (!liveUser || liveUser.userId !== user.userId || liveUser.status !== 'active' || liveUser.isOwner === true) {
          throw new RegistryAuthorError('invalid_credentials', INVALID_CREDENTIALS_MSG);
        }
        const liveAuthor = await hasRegistryAuthorRole(liveUser.userId, input.tenantId, tx);
        if (!liveAuthor) {
          throw new RegistryAuthorError('invalid_credentials', INVALID_CREDENTIALS_MSG);
        }
        const liveCred = await opts.credentials.getCredential(liveUser.userId, 'email-password', tx);
        if (!liveCred || liveCred.hash !== observedHash) {
          throw new RegistryAuthorError('invalid_credentials', INVALID_CREDENTIALS_MSG);
        }

        const pat = await opts.apiTokens.create(
          {
            userId: liveUser.userId,
            tenantId: input.tenantId,
            name: input.tokenName?.trim() || 'hub-cli-login',
            ttlMs: patTtlMs,
            allowedPermissions: [...REGISTRY_AUTHOR_SCOPES],
          },
          { tx },
        );
        issuedToken = {
          token: pat.token,
          tokenId: pat.record.tokenId,
          ...(pat.record.expiresAt !== undefined ? { expiresAt: pat.record.expiresAt } : {}),
        };

        if (opts.securityAudit) {
          await opts.securityAudit.append(
            {
              tenantId: input.tenantId,
              action: 'auth.registry_author.login',
              actorId: liveUser.userId,
              targetId: liveUser.userId,
              outcome: 'allow',
              details: { handle, tokenId: pat.record.tokenId },
            },
            { tx },
          );
        }
      });
    });

    return {
      userId: user.userId,
      tenantId: input.tenantId,
      handle,
      token: issuedToken.token,
      tokenId: issuedToken.tokenId,
      ...(issuedToken.expiresAt !== undefined ? { expiresAt: issuedToken.expiresAt } : {}),
      scopes: [...REGISTRY_AUTHOR_SCOPES],
    };
  };

  void opts.now;
  return { signup, recover, login };
}
