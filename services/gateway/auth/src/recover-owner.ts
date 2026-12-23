/**
 * @module @kb-labs/gateway-auth/recover-owner
 *
 * Offline Exclusive `INV-08` Break-Glass `Owner` Recovery (`recoverOwner`) and
 * single-use exchange (`exchangeRecoveryCode`) (`ADR-0063` §3.4,
 * `S-400.5`–`S-400.7`, `S-400.13`–`S-400.17`).
 *
 * Security invariants:
 * - Refuses execution if active services are running or another recovery writer
 *   holds the maintenance lock (`S-400.13`).
 * - Deterministically resolves `(installationId, tenantId, ownerUserId)` —
 *   supporting passwordless/email-less `Owner`s and explicit `--select-owner <userId>`
 *   appointment for ambiguous pre-ADR-0063 upgrades (`S-400.14`, `S-400.16`).
 * - Within one atomic transaction: sets `Owner` `active`, restores `system:owner`,
 *   revokes all `Owner` session families, revokes all `Owner` `kbl_pat_*` tokens,
 *   invalidates prior recovery tokens, bumps `policyRevision`, stores ONLY the
 *   SHA-256 digest of a 256-bit recovery code (`TTL = 15m`), and delivers the
 *   raw code **exclusively** to `0600` `<platformRoot>/.kb/recovery/owner-recovery.code`
 *   inside `0700` `<platformRoot>/.kb/recovery` (`lstat` + `O_CREAT | O_EXCL` temp
 *   file + `fsync` + atomic rename).
 * - If protected file creation fails (symlink, hardlink, group/world-writable dir,
 *   read-only fs), rolls back the DB recovery token transaction completely (`S-400.15`)!
 * - Zero secret bytes are returned, logged, or placed in errors/reports (`INV-08`).
 * - Automatically unlinks `owner-recovery.code` on consumption, replacement, or expiry sweep.
 */

import { constants as fsConstants, promises as fs } from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import type { HumanPrincipal } from '@kb-labs/core-contracts';
import type { IDocumentDatabase } from '@kb-labs/core-platform/adapters';
import type { ApiTokensStore } from './api-tokens-store.js';
import { issueCsrfToken } from './csrf.js';
import {
  signUserAccessToken,
  signUserRefreshToken,
  type JwtConfig,
} from './jwt.js';
import type { PolicyRevisionsStore } from './policy-revisions-store.js';
import type { RateLimitConfig, RateLimiter } from './rate-limit.js';
import { GatewayAuthError } from './rbac-errors.js';
import {
  RBAC_MIGRATION_STATE_COLLECTION,
  ensureRbacMigrationStateSchema,
  type RbacMigrationStateDoc,
} from './rbac-migration.js';
import {
  DEFAULT_RECOVERY_CODE_TTL_MS,
  hashRecoveryCode,
  type RecoveryTokensStore,
} from './recovery-tokens-store.js';
import type { RoleBindingsStore } from './role-bindings-store.js';
import { BUILTIN_ROLE_IDS, type RolesStore } from './roles-store.js';
import type { SecurityAuditStore } from './security-audit-store.js';
import type { SessionsStore } from './sessions-store.js';
import { runInDocumentTransaction } from './tx-runner.js';
import type { DeviceCtx, TokenInfo } from './user-auth-service.js';
import type { UsersStore } from './users-store.js';

export const RECOVERY_DIR_REL_PATH = path.join('.kb', 'recovery');
export const OWNER_RECOVERY_FILENAME = 'owner-recovery.code' as const;
export const RECOVERY_SESSION_TTL_MS = 60 * 60 * 1000;
const RECOVERY_LOCK_FILENAME = '.owner-recovery.lock' as const;

export function resolveOwnerRecoveryFilePath(platformRoot: string): string {
  return path.join(path.resolve(platformRoot), RECOVERY_DIR_REL_PATH, OWNER_RECOVERY_FILENAME);
}

async function assertSafeExistingDirectory(dirPath: string, label: string): Promise<void> {
  const st = await fs.lstat(dirPath);
  if (st.isSymbolicLink()) {
    throw new GatewayAuthError(
      'KB_AUTH_LOCKED_OUT',
      `INV-08 violation: ${label} "${dirPath}" must not be a symbolic link.`,
    );
  }
  if (!st.isDirectory()) {
    throw new GatewayAuthError(
      'KB_AUTH_LOCKED_OUT',
      `INV-08 violation: ${label} "${dirPath}" is not a directory.`,
    );
  }
  const currentUid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  if (currentUid !== undefined && st.uid !== currentUid) {
    throw new GatewayAuthError(
      'KB_AUTH_LOCKED_OUT',
      `INV-08 violation: ${label} "${dirPath}" is not owned by the current OS user.`,
    );
  }
  // Reject group- or world-writable directories (`0o022`) (`S-400.15`)
  if ((st.mode & 0o022) !== 0) {
    throw new GatewayAuthError(
      'KB_AUTH_LOCKED_OUT',
      `INV-08 violation: ${label} "${dirPath}" must not be group- or world-writable (mode ${(st.mode & 0o777).toString(8)}).`,
    );
  }
}

async function ensureProtectedRecoveryDirectory(platformRoot: string): Promise<string> {
  const resolvedRoot = path.resolve(platformRoot);
  await assertSafeExistingDirectory(resolvedRoot, 'platformRoot');

  const kbDir = path.join(resolvedRoot, '.kb');
  try {
    await fs.lstat(kbDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      await fs.mkdir(kbDir, { mode: 0o700 });
    } else {
      throw err;
    }
  }
  await assertSafeExistingDirectory(kbDir, '.kb directory');

  const recoveryDir = path.join(kbDir, 'recovery');
  try {
    await fs.lstat(recoveryDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      await fs.mkdir(recoveryDir, { mode: 0o700 });
      await fs.chmod(recoveryDir, 0o700);
    } else {
      throw err;
    }
  }

  await assertSafeExistingDirectory(recoveryDir, 'recovery directory');
  const recStat = await fs.lstat(recoveryDir);
  // Enforce strict `0700` owner-only permissions on `<platformRoot>/.kb/recovery` (`S-400.5`, `S-400.15`)
  if ((recStat.mode & 0o077) !== 0) {
    throw new GatewayAuthError(
      'KB_AUTH_LOCKED_OUT',
      `INV-08 violation: recovery directory "${recoveryDir}" must have 0700 owner-only permissions (got ${(recStat.mode & 0o777).toString(8)}).`,
    );
  }
  // Reject read-only recovery directory early
  if ((recStat.mode & 0o200) === 0) {
    throw new GatewayAuthError(
      'KB_AUTH_LOCKED_OUT',
      `Recovery directory "${recoveryDir}" is not owner-writable.`,
    );
  }

  return recoveryDir;
}

async function acquireExclusiveRecoveryProcessLock(
  recoveryDir: string,
): Promise<() => Promise<void>> {
  const lockPath = path.join(recoveryDir, RECOVERY_LOCK_FILENAME);
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(
      lockPath,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
      0o600,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new GatewayAuthError(
        'KB_AUTH_LOCKED_OUT',
        'Another offline Owner recovery operation is already holding the maintenance lock.',
        { cause: error },
      );
    }
    throw new GatewayAuthError(
      'KB_AUTH_LOCKED_OUT',
      `Failed to acquire exclusive recovery lock in "${recoveryDir}".`,
      { cause: error },
    );
  }

  try {
    await handle.writeFile(`${process.pid}\n`, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }

  return async () => {
    try {
      await fs.unlink(lockPath);
    } catch {
      // Ignore cleanup race if already removed
    }
  };
}

/**
 * Safely unlink `<platformRoot>/.kb/recovery/owner-recovery.code` if present and a regular file.
 */
export async function unlinkOwnerRecoveryFile(platformRoot: string): Promise<boolean> {
  const filePath = resolveOwnerRecoveryFilePath(platformRoot);
  try {
    const st = await fs.lstat(filePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return false;
    }
    await fs.unlink(filePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

/**
 * Pre-validate an existing `owner-recovery.code` target (reject symlinks, non-regular
 * files, multi-hardlinks, or unsafe/read-only permissions) BEFORE mutating any DB
 * state or revoking Owner sessions (`M5`, `S-400.15`).
 */
async function validateRecoveryFileTarget(recoveryDir: string): Promise<void> {
  const finalPath = path.join(recoveryDir, OWNER_RECOVERY_FILENAME);
  try {
    const existingSt = await fs.lstat(finalPath);
    if (existingSt.isSymbolicLink()) {
      throw new GatewayAuthError(
        'KB_AUTH_LOCKED_OUT',
        `INV-08 violation: recovery target "${finalPath}" is a symbolic link.`,
      );
    }
    if (!existingSt.isFile()) {
      throw new GatewayAuthError(
        'KB_AUTH_LOCKED_OUT',
        `INV-08 violation: recovery target "${finalPath}" is not a regular file.`,
      );
    }
    if (existingSt.nlink > 1) {
      throw new GatewayAuthError(
        'KB_AUTH_LOCKED_OUT',
        `INV-08 violation: recovery target "${finalPath}" has multiple hardlinks (nlink=${existingSt.nlink}).`,
      );
    }
    if ((existingSt.mode & 0o077) !== 0 || (existingSt.mode & 0o200) === 0) {
      throw new GatewayAuthError(
        'KB_AUTH_LOCKED_OUT',
        `INV-08 violation: existing recovery target "${finalPath}" has unsafe or read-only permissions (${(existingSt.mode & 0o777).toString(8)}).`,
      );
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }
}

async function writeExclusive0600RecoveryFile(
  recoveryDir: string,
  rawSecretCode: string,
): Promise<string> {
  const finalPath = path.join(recoveryDir, OWNER_RECOVERY_FILENAME);

  // Re-verify existing `owner-recovery.code` via `lstat` right before replacing (`S-400.15`)
  await validateRecoveryFileTarget(recoveryDir);
  try {
    await fs.unlink(finalPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }

  const tmpName = `.owner-recovery.${randomBytes(12).toString('hex')}.tmp`;
  const tmpPath = path.join(recoveryDir, tmpName);
  let handle: fs.FileHandle | undefined;

  try {
    handle = await fs.open(
      tmpPath,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
      0o600,
    );
    await handle.chmod(0o600);
    await handle.writeFile(`${rawSecretCode}\n`, 'utf8');
    await handle.sync();
    await handle.close();
    handle = undefined;

    const tmpStat = await fs.lstat(tmpPath);
    if (
      tmpStat.isSymbolicLink() ||
      !tmpStat.isFile() ||
      tmpStat.nlink !== 1 ||
      (tmpStat.mode & 0o777) !== 0o600
    ) {
      throw new GatewayAuthError(
        'KB_AUTH_LOCKED_OUT',
        'INV-08 violation: temporary recovery file failed 0600 integrity check.',
      );
    }

    await fs.rename(tmpPath, finalPath);

    // Sync parent directory best-effort for crash durability
    try {
      const dirHandle = await fs.open(recoveryDir, fsConstants.O_RDONLY);
      try {
        await dirHandle.sync();
      } finally {
        await dirHandle.close();
      }
    } catch {
      // Directory fsync is unsupported on certain virtual filesystems.
    }

    return finalPath;
  } catch (error) {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // Ignore close failure during rollback
      }
    }
    try {
      await fs.unlink(tmpPath);
    } catch {
      // Ignore missing temp file during rollback
    }
    if (error instanceof GatewayAuthError) {
      throw error;
    }
    throw new GatewayAuthError(
      'KB_AUTH_LOCKED_OUT',
      'Failed to write exclusive 0600 Owner recovery file; database recovery token rolled back.',
      { cause: error },
    );
  }
}

export interface RecoverOwnerOptions {
  readonly platformRoot: string;
  readonly installationId?: string;
  readonly tenantId?: string;
  /** Explicit Owner appointment for ambiguous pre-ADR-0063 upgrades (`--select-owner <userId>`, `S-400.16`). */
  readonly selectOwnerUserId?: string;
  readonly ttlMs?: number;
  readonly docs: IDocumentDatabase;
  readonly users: UsersStore;
  readonly roles: RolesStore;
  readonly roleBindings: RoleBindingsStore;
  readonly sessions: SessionsStore;
  readonly apiTokens: ApiTokensStore;
  readonly recoveryTokens: RecoveryTokensStore;
  readonly policyRevisions: PolicyRevisionsStore;
  readonly audit?: SecurityAuditStore;
  /** Optional probe verifying Host, Gateway, and StateDaemon writers are stopped (`S-400.13`). */
  readonly checkActiveServices?: () => Promise<{
    readonly active: boolean;
    readonly reason?: string;
  }>;
  readonly now?: () => number;
}

/**
 * Zero-secret metadata returned by `recoverOwner` (`INV-08`: NEVER contains the raw recovery code!).
 */
export interface RecoverOwnerResult {
  readonly recoveryId: string;
  readonly installationId: string;
  readonly tenantId: string;
  readonly ownerUserId: string;
  readonly recoveryFilePath: string;
  readonly expiresAt: number;
  readonly policyRevision: number;
  readonly repairs: ReadonlyArray<
    | 'owner-selected'
    | 'owner-reactivated'
    | 'system-owner-restored'
    | 'sessions-revoked'
    | 'pats-revoked'
    | 'prior-recovery-tokens-invalidated'
  >;
}

export async function recoverOwner(opts: RecoverOwnerOptions): Promise<RecoverOwnerResult> {
  const nowFn = opts.now ?? Date.now;
  const installationId = opts.installationId ?? path.resolve(opts.platformRoot);
  const ttlMs = opts.ttlMs ?? DEFAULT_RECOVERY_CODE_TTL_MS;

  // 1. Offline exclusivity: refuse execution if any live platform service or writer is active (`S-400.13`)
  if (opts.checkActiveServices) {
    const status = await opts.checkActiveServices();
    if (status.active) {
      throw new GatewayAuthError(
        'KB_AUTH_LOCKED_OUT',
        `Offline Owner recovery refused: active service or database writer detected (${status.reason ?? 'stop Host, Gateway, and StateDaemon first'}).`,
        { hint: 'Run `kb-create stop` to stop all running services before running `kb-create doctor --recover`.' },
      );
    }
  }

  // 2. Verify/create `0700` `<platformRoot>/.kb/recovery` and acquire exclusive process lock (`S-400.13`, `S-400.15`)
  const recoveryDir = await ensureProtectedRecoveryDirectory(opts.platformRoot);
  const releaseLock = await acquireExclusiveRecoveryProcessLock(recoveryDir);

  try {
    // 3. Deterministic `(installationId, tenantId)` resolution (`S-400.14`)
    const knownTenants = await opts.users.listTenantIds();
    let targetTenantId: string;

    if (opts.tenantId !== undefined && opts.tenantId.trim() !== '') {
      targetTenantId = opts.tenantId.trim();
      if (!knownTenants.includes(targetTenantId)) {
        throw new GatewayAuthError(
          'KB_RUNTIME_INPUT_INVALID',
          `Unknown tenant "${targetTenantId}". Known tenants: ${knownTenants.join(', ') || 'none'}.`,
          { details: { field: 'tenant' } },
        );
      }
    } else if (knownTenants.length === 1) {
      targetTenantId = knownTenants[0]!;
    } else if (knownTenants.length > 1) {
      throw new GatewayAuthError(
        'KB_RUNTIME_INPUT_INVALID',
        `Multi-tenant database requires explicit --tenant <tenantId> (${knownTenants.length} tenants present).`,
        {
          details: { field: 'tenant', tenantCount: knownTenants.length },
          hint: 'Re-run `kb-create doctor --recover --tenant <tenantId>`.',
        },
      );
    } else {
      throw new GatewayAuthError(
        'KB_RUNTIME_INPUT_INVALID',
        'Cannot recover Owner: database contains zero tenants/users.',
      );
    }

    const ensureSchemas: Array<() => Promise<void>> = [
      () => opts.users.ensureSchema(),
      () => opts.roles.ensureSchema(),
      () => opts.roleBindings.ensureSchema(),
      () => opts.sessions.ensureSchema(),
      () => opts.apiTokens.ensureSchema(),
      () => opts.recoveryTokens.ensureSchema(),
      () => opts.policyRevisions.ensureSchema(),
      () => ensureRbacMigrationStateSchema(opts.docs),
    ];
    if (opts.audit) {
      ensureSchemas.push(() => opts.audit!.ensureSchema());
    }

    // Validate the target owner AND protected recovery file target BEFORE touching live sessions (`M5`, `S-400.15`)
    const preCandidateOwner = opts.selectOwnerUserId
      ? await opts.users.getById(opts.selectOwnerUserId)
      : await opts.users.findOwnerByTenant(targetTenantId);

    if (!preCandidateOwner || preCandidateOwner.tenantId !== targetTenantId) {
      throw new GatewayAuthError(
        'KB_RUNTIME_INPUT_INVALID',
        opts.selectOwnerUserId
          ? `Selected user "${opts.selectOwnerUserId}" does not exist in tenant "${targetTenantId}".`
          : `Tenant "${targetTenantId}" has no appointed root Owner (ambiguous migration); pass --select-owner <userId>.`,
        {
          details: { tenantId: targetTenantId },
          hint: `Run \`kb-create doctor --recover --tenant ${targetTenantId} --select-owner <userId>\`.`,
        },
      );
    }

    await validateRecoveryFileTarget(recoveryDir);

    // 4. Atomic maintenance DB transaction (including session revocation!) + exclusive `0600` file write
    // Rolls back DB and preserves existing Owner sessions on file delivery failure (`M5`, `S-400.15`)!
    let writtenFilePath: string | undefined;
    let committedRevision: number | undefined;

    try {
      const outcome = await runInDocumentTransaction(
        opts.docs,
        ensureSchemas,
        async (tx): Promise<RecoverOwnerResult> => {
          const repairs: Array<RecoverOwnerResult['repairs'][number]> = [];
          const ts = nowFn();

          let owner = opts.selectOwnerUserId
            ? await opts.users.setOwner(targetTenantId, opts.selectOwnerUserId, { tx })
            : await opts.users.findOwnerByTenant(targetTenantId, tx);

          if (opts.selectOwnerUserId) {
            repairs.push('owner-selected');
          }

          if (!owner || owner.tenantId !== targetTenantId) {
            throw new GatewayAuthError(
              'KB_RUNTIME_INPUT_INVALID',
              `Root Owner could not be resolved for tenant "${targetTenantId}".`,
            );
          }

          // Mark persisted migration state as resolved (R3-C1)
          const [migrationState] = await tx.find<RbacMigrationStateDoc>(
            RBAC_MIGRATION_STATE_COLLECTION,
            { tenantId: { $eq: targetTenantId } },
            { limit: 1 },
          );
          if (migrationState) {
            await tx.updateOne<RbacMigrationStateDoc>(
              RBAC_MIGRATION_STATE_COLLECTION,
              { tenantId: { $eq: targetTenantId } },
              {
                $set: {
                  status: 'resolved',
                  resolvedOwnerUserId: owner.userId,
                  resolvedAt: ts,
                },
              },
            );
          } else {
            await tx.insertOne<RbacMigrationStateDoc>(RBAC_MIGRATION_STATE_COLLECTION, {
              tenantId: targetTenantId,
              status: 'resolved',
              candidateAdminUserIds: [],
              recordedAt: ts,
              resolvedOwnerUserId: owner.userId,
              resolvedAt: ts,
            });
          }

          if (owner.status !== 'active') {
            await opts.users.setStatus(owner.userId, 'active', { tx });
            owner = (await opts.users.getById(owner.userId, tx))!;
            repairs.push('owner-reactivated');
          }

          await opts.sessions.revokeAllUserSessionsInTx(owner.userId, tx);
          repairs.push('sessions-revoked');

          await opts.roles.ensureBuiltInRoles(targetTenantId, tx);
          await opts.roleBindings.addBinding(
            {
              tenantId: targetTenantId,
              scopeType: 'organization',
              userId: owner.userId,
              roleId: BUILTIN_ROLE_IDS.SYSTEM_OWNER,
              originType: 'system',
              originRef: 'owner-recovery',
              grantedBy: 'system:recover-owner',
            },
            { tx, bumpRevision: false },
          );
          repairs.push('system-owner-restored');

          const revokedPats = await opts.apiTokens.revokeAllForUser(owner.userId, { tx });
          if (revokedPats > 0) {
            repairs.push('pats-revoked');
          }

          const invalidatedPrior = await opts.recoveryTokens.invalidateAllForTenant(
            targetTenantId,
            { tx },
          );
          if (invalidatedPrior > 0) {
            repairs.push('prior-recovery-tokens-invalidated');
          }

          const policyRevision = await opts.policyRevisions.bumpRevision(targetTenantId, {
            tx,
            deferPublish: true,
          });
          committedRevision = policyRevision;

          // Generate 256-bit (32-byte) recovery code; store ONLY SHA-256 digest in DB (`INV-08`)!
          const rawCode = randomBytes(32).toString('base64url');
          const tokenHash = hashRecoveryCode(rawCode);
          const recoveryId = randomUUID();
          const expiresAt = ts + ttlMs;

          await opts.recoveryTokens.insertDigest(
            {
              recoveryId,
              installationId,
              tenantId: targetTenantId,
              ownerUserId: owner.userId,
              tokenHash,
              expiresAt,
            },
            { tx },
          );

          if (opts.audit) {
            await opts.audit.append(
              {
                tenantId: targetTenantId,
                action: 'owner.recovery.issued',
                targetId: owner.userId,
                outcome: 'info',
                details: {
                  recoveryId,
                  installationId,
                  expiresAt,
                  repairs,
                },
              },
              { tx },
            );
          }

          // Deliver `0600` file INSIDE the transaction callback: if file creation fails,
          // throwing here rolls back the `recovery_tokens` digest and all mutations (`S-400.15`)!
          const recoveryFilePath = await writeExclusive0600RecoveryFile(recoveryDir, rawCode);
          writtenFilePath = recoveryFilePath;

          return {
            recoveryId,
            installationId,
            tenantId: targetTenantId,
            ownerUserId: owner.userId,
            recoveryFilePath,
            expiresAt,
            policyRevision,
            repairs,
          };
        },
      );

      if (committedRevision !== undefined) {
        await opts.policyRevisions.publishRevisionUpdate(targetTenantId, committedRevision);
      }
      return outcome;
    } catch (error) {
      if (writtenFilePath) {
        await unlinkOwnerRecoveryFile(opts.platformRoot).catch(() => undefined);
      }
      throw error;
    }
  } finally {
    await releaseLock();
  }
}

export interface ExchangeRecoveryCodeOptions {
  readonly rawCode: string;
  readonly tenantId?: string;
  readonly platformRoot?: string;
  readonly surface?: 'browser' | 'cli';
  readonly deviceCtx?: DeviceCtx;
  readonly rateLimiter?: RateLimiter;
  readonly rateLimitConfig?: RateLimitConfig;
  readonly rateLimitKey?: string;
  readonly users: UsersStore;
  readonly recoveryTokens: RecoveryTokensStore;
  readonly sessions: SessionsStore;
  readonly audit?: SecurityAuditStore;
  readonly jwtConfig?: JwtConfig;
  readonly accessTtlSec?: number;
  readonly refreshTtlSec?: number;
  readonly now?: () => number;
}

export interface ExchangeRecoveryCodeResult {
  readonly principal: HumanPrincipal;
  readonly ownerUserId: string;
  readonly tenantId: string;
  readonly familyId: string;
  readonly csrf: string;
  readonly access?: TokenInfo;
  readonly refresh?: TokenInfo;
}

/**
 * Atomically exchange a one-time break-glass recovery code (`POST /api/auth/recover`,
 * `S-400.6`, `S-400.7`, `S-400.15`, `S-400.17`).
 *
 * - Enforces optional rate limiting (`429` on burst guesses).
 * - Consumes SHA-256 digest atomically once (`401 KB_AUTH_RECOVERY_INVALID` on replay/expired/unknown).
 * - Unlinks `<platformRoot>/.kb/recovery/owner-recovery.code`.
 * - Establishes a bounded `owner-reauthenticated` repair session (`source: 'recovery-session'`
 *   for browser `/recover` so it does not auto-qualify for unrelated `operatorOnly` prompts, or
 *   `'cli-session'` with `'owner-reauthenticated'` for `kb auth recover --code-stdin`).
 */
export async function exchangeRecoveryCode(
  opts: ExchangeRecoveryCodeOptions,
): Promise<ExchangeRecoveryCodeResult> {
  if (opts.rateLimiter) {
    const rl = await opts.rateLimiter.check(
      opts.rateLimitKey ?? 'auth:recover',
      opts.rateLimitConfig ?? { max: 5, windowMs: 60_000 },
    );
    if (!rl.allowed) {
      throw new GatewayAuthError(
        'KB_AUTH_RECOVERY_INVALID',
        'Too many recovery attempts; try again later.',
        { httpStatus: 429, details: { retryAfterSec: rl.retryAfterSec } },
      );
    }
  }

  // Sweep expired local file if no live tokens remain (`S-400.15`)
  if (opts.platformRoot && !(await opts.recoveryTokens.hasAnyLiveToken())) {
    await unlinkOwnerRecoveryFile(opts.platformRoot).catch(() => undefined);
  }

  const consumed = await opts.recoveryTokens.consumeByCode(opts.rawCode, {
    tenantId: opts.tenantId,
  });

  if (!consumed) {
    if (opts.audit && opts.tenantId) {
      await opts.audit.append({
        tenantId: opts.tenantId,
        action: 'owner.recovery.exchange_denied',
        outcome: 'deny',
        code: 'KB_AUTH_RECOVERY_INVALID',
      });
    }
    throw new GatewayAuthError(
      'KB_AUTH_RECOVERY_INVALID',
      'Recovery code is invalid, expired, or has already been used.',
    );
  }

  // Unlink local `0600` recovery file immediately upon consumption (`S-400.6`, `S-400.15`)
  if (opts.platformRoot) {
    await unlinkOwnerRecoveryFile(opts.platformRoot).catch(() => undefined);
  }

  const owner = await opts.users.getById(consumed.ownerUserId);
  if (!owner || owner.status !== 'active' || owner.isOwner !== true) {
    throw new GatewayAuthError(
      'KB_AUTH_RECOVERY_INVALID',
      'Target Owner account is inactive or no longer appointed as Owner.',
    );
  }

  const nowMs = (opts.now ?? Date.now)();
  const session = await opts.sessions.createSession({
    userId: owner.userId,
    tenantId: owner.tenantId,
    deviceCtx: opts.deviceCtx ?? {},
    surface: 'recovery',
    ownerStepUpUntil: nowMs + RECOVERY_SESSION_TTL_MS,
    absoluteExpiresAt: nowMs + RECOVERY_SESSION_TTL_MS,
  });

  const csrf = issueCsrfToken();
  let access: TokenInfo | undefined;
  let refresh: TokenInfo | undefined;

  if (opts.jwtConfig) {
    const maxRecoverySec = Math.floor(RECOVERY_SESSION_TTL_MS / 1000);
    const accessTtlSec = Math.min(opts.accessTtlSec ?? 15 * 60, maxRecoverySec);
    const refreshTtlSec = Math.min(opts.refreshTtlSec ?? maxRecoverySec, maxRecoverySec);
    const signedAccess = await signUserAccessToken(
      {
        userId: owner.userId,
        tenantId: owner.tenantId,
        familyId: session.familyId,
        ttlSec: accessTtlSec,
        surface: 'recovery',
      },
      opts.jwtConfig,
    );
    const signedRefresh = await signUserRefreshToken(
      {
        userId: owner.userId,
        tenantId: owner.tenantId,
        familyId: session.familyId,
        ttlSec: refreshTtlSec,
        jti: session.refreshJti,
      },
      opts.jwtConfig,
    );
    access = { token: signedAccess.token, expiresInSec: accessTtlSec };
    refresh = { token: signedRefresh, expiresInSec: refreshTtlSec };
  }

  const principal: HumanPrincipal = {
    kind: 'human',
    userId: owner.userId,
    tenantId: owner.tenantId,
    sessionFamilyId: session.familyId,
    source: opts.surface === 'cli' ? 'cli-session' : 'recovery-session',
    assurance: 'owner-reauthenticated',
    isOwner: true,
  };

  if (opts.audit) {
    await opts.audit.append({
      tenantId: owner.tenantId,
      action: 'owner.recovery.exchanged',
      actorId: owner.userId,
      targetId: consumed.recoveryId,
      outcome: 'allow',
      details: {
        surface: opts.surface ?? 'browser',
        familyId: session.familyId,
      },
    });
  }

  return {
    principal,
    ownerUserId: owner.userId,
    tenantId: owner.tenantId,
    familyId: session.familyId,
    csrf,
    ...(access !== undefined ? { access } : {}),
    ...(refresh !== undefined ? { refresh } : {}),
  };
}

/**
 * Expiry sweep helper: unlinks `<platformRoot>/.kb/recovery/owner-recovery.code`
 * once all persisted recovery tokens have expired, been consumed, or been revoked (`S-400.15`).
 */
export async function sweepExpiredOwnerRecoveryArtifacts(
  recoveryTokens: RecoveryTokensStore,
  platformRoot: string,
): Promise<boolean> {
  if (await recoveryTokens.hasAnyLiveToken()) {
    return false;
  }
  return unlinkOwnerRecoveryFile(platformRoot);
}
