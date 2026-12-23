/**
 * @module @kb-labs/gateway-app/recover
 *
 * Offline administrator account recovery for standalone and Docker Compose
 * gateway deployments (`kb-gateway-recover`).
 *
 * It works directly against the gateway's document database (no HTTP, no
 * running gateway, no `kb-create` or `@kb-labs/host-app` dependency), so
 * operators can recover access on VPS/container deployments when nobody can
 * log in: forgotten password, lost credential, disabled admin, or missing
 * membership.
 *
 * Safety rules:
 * - Refuses to run while something listens on the configured gateway host/port
 *   (avoiding concurrent SQLite writes), unless `--skip-port-check` is passed
 *   together with an explicit `--db <path>` that points to a different file
 *   than the configured live database path.
 * - Without `--yes` it is a dry run: it reports what is wrong and what would
 *   be repaired, and changes nothing.
 * - Never accepts a password as a CLI argument (it would land in shell history
 *   and `ps`): pass it on stdin with `--password-stdin`, or let `--generate`
 *   mint a strong random password and print it once.
 * - When `--email` is omitted and exactly one `tenant-admin` user exists in
 *   the tenant, it auto-selects that admin. When zero or multiple admins exist,
 *   it lists candidates (where available) and fails closed.
 */

import { randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import type { IDocumentDatabase } from "@kb-labs/core-platform";
import {
  ApiTokensStore,
  CredentialsStore,
  GatewayAuthError,
  MembershipsStore,
  PolicyRevisionsStore,
  RecoveryTokensStore,
  ResetAdminError,
  RoleBindingsStore,
  RolesStore,
  SecurityAuditStore,
  SessionsStore,
  UsersStore,
  canonicalizeEmail,
  createPasswordPolicy,
  recoverOwner,
  resetAdmin,
  type RecoverOwnerResult,
  type ResetAdminRepair,
  type User,
  type UserStatus,
} from "@kb-labs/gateway-auth";
import { DEFAULT_BOOTSTRAP_TENANT } from "./access.js";

export const DEFAULT_TENANT = DEFAULT_BOOTSTRAP_TENANT;
export const DEFAULT_GATEWAY_HOST = "127.0.0.1";
export const DEFAULT_GATEWAY_PORT = 4000;
export const RECOVERY_ERROR_CODE = "KB_GATEWAY_RECOVERY_FAILED";

export interface RecoverArgs {
  email?: string;
  tenant?: string;
  db?: string;
  host?: string;
  port?: number;
  skipPortCheck: boolean;
  passwordStdin: boolean;
  generate: boolean;
  yes: boolean;
  json: boolean;
  selectOwner?: string;
  platformRoot?: string;
  ownerCode?: boolean;
}

/** A command line the tool cannot act on (wrong flags); exit status 2. */
export class RecoverUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RecoverUsageError";
  }
}

function parsePort(raw: string | undefined): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!/^\d+$/.test(raw)) {
    throw new RecoverUsageError(`Invalid --port value "${raw}": expected an integer between 1 and 65535.`);
  }
  const parsed = Number.parseInt(raw, 10);
  if (parsed < 1 || parsed > 65535) {
    throw new RecoverUsageError(`Invalid --port value "${raw}": expected an integer between 1 and 65535.`);
  }
  return parsed;
}

/** Parses CLI flags. Unknown flags (including `--password`) are rejected. */
export function parseRecoverArgs(argv: readonly string[]): RecoverArgs {
  try {
    const { values } = parseArgs({
      args: [...argv],
      strict: true,
      options: {
        email: { type: "string" },
        tenant: { type: "string" },
        db: { type: "string" },
        host: { type: "string" },
        port: { type: "string" },
        "skip-port-check": { type: "boolean", default: false },
        "password-stdin": { type: "boolean", default: false },
        generate: { type: "boolean", default: false },
        "select-owner": { type: "string" },
        "platform-root": { type: "string" },
        "owner-code": { type: "boolean", default: false },
        yes: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
      },
    });
    return {
      email: values.email,
      tenant: values.tenant,
      db: values.db,
      host: values.host,
      port: parsePort(values.port),
      skipPortCheck: values["skip-port-check"] ?? false,
      passwordStdin: values["password-stdin"] ?? false,
      generate: values.generate ?? false,
      yes: values.yes ?? false,
      json: values.json ?? false,
      ...(values["select-owner"] !== undefined ? { selectOwner: values["select-owner"] } : {}),
      ...(values["platform-root"] !== undefined ? { platformRoot: values["platform-root"] } : {}),
      ...(values["owner-code"] ? { ownerCode: true } : {}),
    };
  } catch (error) {
    if (error instanceof RecoverUsageError) {
      throw error;
    }
    const base = error instanceof Error ? error.message : String(error);
    const suffix = base.includes("--password")
      ? " Passwords are never accepted as CLI arguments; use --password-stdin or --generate."
      : "";
    throw new RecoverUsageError(`${base}${suffix}`);
  }
}

/** The slice of the `gateway` config section the recovery reads. */
export interface GatewayAuthSlice {
  host?: string;
  port?: number;
  auth?: {
    bcryptCost?: number;
    passwordPolicy?: { minLength?: number; maxLength?: number; hibpEnabled?: boolean };
    bootstrap?: { tenantId?: string; adminEmail?: string };
  };
}

export interface RecoverLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

export interface RecoverOutput {
  write(text: string): void;
  error(text: string): void;
  json(value: unknown): void;
}

export interface RecoverContext {
  /** The `gateway` config section of the effective config. */
  gateway: GatewayAuthSlice;
  /** Undefined when no persistent documentDatabase is configured. */
  documentDatabase: IDocumentDatabase | undefined;
  /** Resolved live database file path from platform config, if known. */
  configuredDbPath?: string;
  /** Platform root directory where `.kb/recovery/owner-recovery.code` is written (`INV-08`). */
  platformRoot?: string;
  /** Optional installation ID from active receipt. */
  installationId?: string;
  env: NodeJS.ProcessEnv;
  readStdin(): Promise<string>;
  isPortListening(host: string, port: number): Promise<boolean>;
  logger: RecoverLogger;
  out: RecoverOutput;
}

export interface AdminCandidate {
  email: string;
  status: UserStatus;
  userId: string;
}

export interface RecoverResult {
  ok: boolean;
  dryRun?: boolean;
  email?: string;
  tenantId?: string;
  userId?: string;
  outcome?: "created" | "reset";
  /** What was (or, on a dry run, would be) repaired. */
  repairs?: ResetAdminRepair[];
  /** Present only with --generate on a real run. Shown once. */
  generatedPassword?: string;
  /** Zero-secret break-glass Owner recovery metadata (`INV-08`: never includes the raw code!). */
  ownerRecovery?: RecoverOwnerResult;
  error?: {
    code: string;
    message: string;
    hint: string;
    candidates?: AdminCandidate[];
  };
}

function normalizePathForCompare(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch {
    return resolve(filePath);
  }
}

function isOwnerCodeMode(args: RecoverArgs, platformRoot?: string): boolean {
  if (args.ownerCode === true || args.selectOwner !== undefined) {
    return true;
  }
  return Boolean(
    !args.passwordStdin &&
      !args.generate &&
      !args.email &&
      (args.platformRoot || platformRoot),
  );
}

/** Validates flag combinations and `--skip-port-check` safety rules. */
export function validateRecoverFlags(
  args: RecoverArgs,
  configuredDbPath?: string,
  platformRoot?: string,
): { message: string; hint: string } | undefined {
  if (args.passwordStdin && args.generate) {
    return {
      message: "Use either --password-stdin or --generate, not both.",
      hint: "Run kb-gateway-recover with exactly one password source (--password-stdin or --generate).",
    };
  }
  if ((args.ownerCode || args.selectOwner !== undefined) && (args.passwordStdin || args.generate)) {
    return {
      message: "--owner-code / --select-owner cannot be combined with --password-stdin or --generate.",
      hint: "Run kb-gateway-recover --owner-code --yes (or --select-owner <userId> --yes) to write an exclusive 0600 Owner recovery code file.",
    };
  }
  if (args.yes && !args.passwordStdin && !args.generate && !isOwnerCodeMode(args, platformRoot)) {
    return {
      message: "A password source is required to apply: pass --password-stdin or --generate.",
      hint: "Re-run with --password-stdin --yes or --generate --yes.",
    };
  }
  if (args.db !== undefined && args.db.trim() === "") {
    return {
      message: "--db must be a non-empty file path.",
      hint: "Pass a valid SQLite path to --db <path>, or omit --db to use the configured database.",
    };
  }
  if (args.skipPortCheck) {
    if (!args.db) {
      return {
        message: "--skip-port-check requires an explicit --db <path> pointing to an isolated database copy.",
        hint: "Stop the gateway first, or copy the database file and pass --db <copy> --skip-port-check.",
      };
    }
    if (
      configuredDbPath &&
      normalizePathForCompare(args.db) === normalizePathForCompare(configuredDbPath)
    ) {
      return {
        message: `--skip-port-check cannot be used with the live configured database path (${configuredDbPath}).`,
        hint: "Stop the gateway first, or copy the database to an isolated path and pass --db <copy> --skip-port-check.",
      };
    }
  }
  return undefined;
}

/**
 * Resolves the target tenant in the gateway's order:
 * explicit flag, config, GATEWAY_BOOTSTRAP_TENANT_ID, KB_AUTH_BOOTSTRAP_TENANT_ID, default.
 */
export function resolveTenantId(args: RecoverArgs, context: Pick<RecoverContext, "gateway" | "env">): string {
  return (
    args.tenant ??
    context.gateway.auth?.bootstrap?.tenantId ??
    context.env.GATEWAY_BOOTSTRAP_TENANT_ID ??
    context.env.KB_AUTH_BOOTSTRAP_TENANT_ID ??
    DEFAULT_TENANT
  );
}

/** Host and port used for the running-gateway guard. */
export function resolveGuardTarget(
  args: RecoverArgs,
  gateway: GatewayAuthSlice,
): { host: string; port: number } {
  return {
    host: args.host ?? gateway.host ?? DEFAULT_GATEWAY_HOST,
    port: args.port ?? gateway.port ?? DEFAULT_GATEWAY_PORT,
  };
}

async function planRepairs(
  existing: User | null,
  tenantId: string,
  memberships: MembershipsStore,
): Promise<ResetAdminRepair[]> {
  if (!existing) {
    return ["user-created", "credential-set", "membership-created"];
  }
  const repairs: ResetAdminRepair[] = [];
  if (existing.status !== "active") {
    repairs.push("user-reactivated");
  }
  repairs.push("credential-set");
  const membership = (await memberships.listByUser(existing.userId)).find(
    (m) => m.tenantId === tenantId,
  );
  if (!membership) {
    repairs.push("membership-created");
  } else if (membership.groupId !== "tenant-admin") {
    repairs.push("membership-promoted");
  }
  return repairs;
}

interface AdminIdentity {
  email: string;
  tenantId: string;
}

interface Stores {
  users: UsersStore;
  credentials: CredentialsStore;
  memberships: MembershipsStore;
  sessions: SessionsStore;
}

async function listTenantAdmins(
  tenantId: string,
  users: UsersStore,
  memberships: MembershipsStore,
): Promise<User[]> {
  const tenantMemberships = await memberships.listByTenant(tenantId);
  const adminUserIds = [
    ...new Set(
      tenantMemberships
        .filter((m) => m.groupId === "tenant-admin")
        .map((m) => m.userId),
    ),
  ];
  if (adminUserIds.length === 0) {
    return [];
  }
  const resolved = await Promise.all(adminUserIds.map((userId) => users.getById(userId)));
  return resolved
    .filter((u): u is User => u !== null)
    .sort((a, b) => a.email.localeCompare(b.email));
}

function formatCandidates(candidates: readonly AdminCandidate[]): string {
  return candidates.map((c) => `${c.email} (status=${c.status})`).join(", ");
}

function toCandidates(users: readonly User[]): AdminCandidate[] {
  return users.map((u) => ({ email: u.email, status: u.status, userId: u.userId }));
}

function reportDryRun(
  args: RecoverArgs,
  out: RecoverOutput,
  identity: AdminIdentity,
  existing: User | null,
  repairs: ResetAdminRepair[],
): void {
  const dry: RecoverResult = {
    ok: true,
    dryRun: true,
    ...identity,
    userId: existing?.userId,
    outcome: existing ? "reset" : "created",
    repairs,
  };
  if (args.json) {
    out.json(dry);
    return;
  }
  out.write(
    `Dry run — nothing changed.\n  Admin:  ${identity.email} (tenant ${identity.tenantId})\n` +
      (existing ? `  State:  exists, status=${existing.status}\n` : "  State:  does not exist\n") +
      `  Would:  ${repairs.join(", ")}, revoke all sessions\n` +
      "Re-run with --yes and --password-stdin or --generate to apply.\n",
  );
}

function reportApplied(
  args: RecoverArgs,
  out: RecoverOutput,
  result: Awaited<ReturnType<typeof resetAdmin>>,
  generated: string | undefined,
): void {
  if (args.json) {
    out.json({
      ok: true,
      dryRun: false,
      email: result.email,
      tenantId: result.tenantId,
      userId: result.userId,
      outcome: result.outcome,
      repairs: result.repairs,
      ...(generated ? { generatedPassword: generated } : {}),
    } satisfies RecoverResult);
    return;
  }
  out.write(
    `Admin ${result.outcome === "created" ? "created" : "restored"}: ${result.email} (tenant ${result.tenantId})\n` +
      `  Changes: ${result.repairs.join(", ")}; all sessions revoked\n` +
      (generated ? `  Password: ${generated}\n  Save it now — it is not shown again.\n` : ""),
  );
}

/**
 * Runs the recovery and returns the process exit status: 0 on success (a dry
 * run included), 1 when the recovery could not be done.
 */
export async function runRecover(args: RecoverArgs, context: RecoverContext): Promise<number> {
  const { out, gateway } = context;
  const fail = (message: string, hint: string, candidates?: AdminCandidate[]): number => {
    const errorPayload = {
      code: RECOVERY_ERROR_CODE,
      message,
      hint,
      ...(candidates && candidates.length > 0 ? { candidates } : {}),
    };
    if (args.json) {
      out.json({ ok: false, error: errorPayload } satisfies RecoverResult);
    } else {
      out.error(`${RECOVERY_ERROR_CODE}: ${message}\nNext: ${hint}`);
    }
    return 1;
  };

  const effectivePlatformRoot = args.platformRoot ?? context.platformRoot;
  const flagProblem = validateRecoverFlags(args, context.configuredDbPath, effectivePlatformRoot);
  if (flagProblem) {
    return fail(flagProblem.message, flagProblem.hint);
  }

  const docs = context.documentDatabase;
  if (!docs) {
    return fail(
      "No persistent documentDatabase is configured for this gateway, so there is no admin account on disk to recover. " +
        "Check `platform.adapters.documentDatabase` in kb.config.json or pass --db <path>.",
      "Pass --db <path-to-sqlite> or configure platform.adapters.documentDatabase, then retry.",
    );
  }

  if (!args.skipPortCheck) {
    const { host, port } = resolveGuardTarget(args, gateway);
    if (await context.isPortListening(host, port)) {
      return fail(
        `Something is listening on ${host}:${port}, so the gateway may be running and writing to the database.`,
        "Stop the gateway container/process first (e.g. docker compose stop gateway), then retry recovery.",
      );
    }
  }

  if (isOwnerCodeMode(args, effectivePlatformRoot)) {
    if (!effectivePlatformRoot) {
      return fail(
        "Platform root directory is required for break-glass Owner recovery.",
        "Pass --platform-root <dir> to kb-gateway-recover.",
      );
    }
    const tenantId = resolveTenantId(args, context);
    if (!args.yes) {
      if (args.json) {
        out.json({
          ok: true,
          dryRun: true,
          tenantId,
          ...(args.selectOwner ? { userId: args.selectOwner } : {}),
        } satisfies RecoverResult);
      } else {
        out.write(
          `Dry run — nothing changed.\n  Tenant: ${tenantId}\n` +
            `  Would:  restore Owner, revoke sessions/PATs, and write 0600 .kb/recovery/owner-recovery.code\n` +
            "Re-run with --yes to apply.\n",
        );
      }
      return 0;
    }

    const policyRevisions = new PolicyRevisionsStore(docs);
    const securityAudit = new SecurityAuditStore(docs);
    const users = new UsersStore(docs);
    const roles = new RolesStore(docs, { policyRevisions });
    const memberships = new MembershipsStore(docs);
    const roleBindings = new RoleBindingsStore(docs, {
      policyRevisions,
      legacyMemberships: memberships,
    });
    const sessions = new SessionsStore(docs, { refreshTtlMs: 0, graceWindowMs: 0 });
    const apiTokens = new ApiTokensStore(docs);
    const recoveryTokens = new RecoveryTokensStore(docs);

    try {
      const recovered = await recoverOwner({
        platformRoot: effectivePlatformRoot,
        ...(context.installationId ? { installationId: context.installationId } : {}),
        tenantId,
        ...(args.selectOwner ? { selectOwnerUserId: args.selectOwner } : {}),
        docs,
        users,
        roles,
        roleBindings,
        sessions,
        apiTokens,
        recoveryTokens,
        policyRevisions,
        audit: securityAudit,
      });

      // INV-08: NEVER output raw secret bytes to stdout, JSON, or logs!
      if (args.json) {
        out.json({
          ok: true,
          dryRun: false,
          tenantId: recovered.tenantId,
          userId: recovered.ownerUserId,
          outcome: "reset",
          ownerRecovery: recovered,
        } satisfies RecoverResult);
      } else {
        out.write(
          `Owner recovery code written for user ${recovered.ownerUserId} (tenant ${recovered.tenantId}).\n` +
            `  File:    ${recovered.recoveryFilePath} (mode 0600, expires ${new Date(recovered.expiresAt).toISOString()})\n` +
            `  Changes: ${recovered.repairs.join(", ")}\n` +
            "  Exchange the code via Studio /recover or POST /api/auth/recover after restarting the gateway.\n",
        );
      }
      return 0;
    } catch (err) {
      if (err instanceof GatewayAuthError) {
        return fail(
          err.message,
          err.hint ?? "Pass --select-owner <userId> if multiple candidate administrators exist.",
        );
      }
      throw err;
    }
  }

  const stores: Stores = {
    users: new UsersStore(docs),
    credentials: new CredentialsStore(docs),
    memberships: new MembershipsStore(docs),
    sessions: new SessionsStore(docs, { refreshTtlMs: 0, graceWindowMs: 0 }),
  };

  const tenantId = resolveTenantId(args, context);
  let email = args.email ? canonicalizeEmail(args.email) : "";
  if (args.email !== undefined && !email) {
    return fail("Admin email cannot be empty.", "Pass a valid address to --email <email>.");
  }

  if (!email) {
    const admins = await listTenantAdmins(tenantId, stores.users, stores.memberships);
    if (admins.length === 1) {
      email = admins[0]!.email;
    } else if (admins.length >= 2) {
      const candidates = toCandidates(admins);
      return fail(
        `Multiple admin users exist in tenant "${tenantId}": ${formatCandidates(candidates)}.`,
        "Re-run with --email <email> to select which admin to recover.",
        candidates,
      );
    } else {
      const configuredEmail = canonicalizeEmail(
        context.env.GATEWAY_BOOTSTRAP_ADMIN_EMAIL ?? gateway.auth?.bootstrap?.adminEmail ?? "",
      );
      if (configuredEmail) {
        email = configuredEmail;
      } else {
        const tenantUsers = (await stores.users.listByTenant(tenantId)).sort((a, b) =>
          a.email.localeCompare(b.email),
        );
        const candidates = toCandidates(tenantUsers);
        const details =
          candidates.length > 0
            ? ` Found non-admin users: ${formatCandidates(candidates)}.`
            : "";
        return fail(
          `No admin user found in tenant "${tenantId}".${details}`,
          "Pass --email <email> (or set GATEWAY_BOOTSTRAP_ADMIN_EMAIL) to create or promote an admin.",
          candidates.length > 0 ? candidates : undefined,
        );
      }
    }
  }

  const identity: AdminIdentity = { email, tenantId };
  const existing = await stores.users.findByEmailTenant(identity.email, identity.tenantId);
  if (!args.yes) {
    reportDryRun(args, out, identity, existing, await planRepairs(existing, identity.tenantId, stores.memberships));
    return 0;
  }

  const generated = args.generate ? randomBytes(18).toString("base64url") : undefined;
  const password = generated ?? (await context.readStdin());
  if (!password) {
    return fail(
      "Empty password on stdin.",
      "Pipe a non-empty password to kb-gateway-recover --password-stdin --yes.",
    );
  }
  try {
    reportApplied(args, out, await applyRecovery(context, stores, identity, password), generated);
    return 0;
  } catch (error) {
    if (error instanceof ResetAdminError) {
      return fail(
        error.message,
        "Pass a password that meets the configured policy to kb-gateway-recover --password-stdin --yes.",
      );
    }
    throw error;
  }
}

function applyRecovery(
  context: RecoverContext,
  stores: Stores,
  identity: AdminIdentity,
  password: string,
): ReturnType<typeof resetAdmin> {
  const auth = context.gateway.auth;
  const policy = auth?.passwordPolicy;
  return resetAdmin({
    ...stores,
    passwordPolicy: createPasswordPolicy({
      minLength: policy?.minLength ?? 8,
      maxLength: policy?.maxLength ?? 256,
      hibpEnabled: policy?.hibpEnabled ?? true,
    }),
    bcryptCost: auth?.bcryptCost ?? 12,
    ...identity,
    password,
    logger: {
      info: (...logArgs) => context.logger.info(String(logArgs[0]), asRecord(logArgs[1])),
      warn: (...logArgs) => context.logger.warn(String(logArgs[0]), asRecord(logArgs[1])),
    },
  });
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
}
