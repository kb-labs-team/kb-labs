/**
 * @module @kb-labs/host-app/recover
 *
 * Administrator account recovery, run by the launcher as
 * `kb-create doctor --recover` while the host is stopped (ADR-0045: lifecycle
 * and recovery entries live in the launcher, not in the `kb` CLI).
 *
 * It works offline against the platform document database (the one the gateway
 * uses), so it is the way back in when nobody can log in: forgotten password,
 * lost credential, disabled admin, missing membership. It does not talk to the
 * gateway, and refuses to run while something listens on the configured
 * gateway port (a concurrent sqlite writer).
 *
 * Without `--yes` it is a dry run: it reports what is wrong and what would be
 * repaired, and changes nothing. The password is never accepted as an argument
 * (it would land in shell history and `ps`): pass it on stdin with
 * `--password-stdin`, or let `--generate` mint one and print it once.
 *
 * The module is pure over its inputs (`RecoverContext`); `recover-bin.ts` wires
 * the real platform, so tests run against an in-memory database.
 */

import { randomBytes } from "node:crypto";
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
} from "@kb-labs/gateway-auth";

export const DEFAULT_TENANT = "kblabs-cloud";
const DEFAULT_GATEWAY_HOST = "127.0.0.1";
const DEFAULT_GATEWAY_PORT = 4000;

export interface RecoverArgs {
  email?: string;
  tenant?: string;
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

/** Parses the flags the launcher forwards. Unknown flags are rejected. */
export function parseRecoverArgs(argv: readonly string[]): RecoverArgs {
  try {
    const { values } = parseArgs({
      args: [...argv],
      strict: true,
      options: {
        email: { type: "string" },
        tenant: { type: "string" },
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
      passwordStdin: values["password-stdin"] ?? false,
      generate: values.generate ?? false,
      yes: values.yes ?? false,
      json: values.json ?? false,
      ...(values["select-owner"] !== undefined ? { selectOwner: values["select-owner"] } : {}),
      ...(values["platform-root"] !== undefined ? { platformRoot: values["platform-root"] } : {}),
      ...(values["owner-code"] ? { ownerCode: true } : {}),
    };
  } catch (error) {
    throw new RecoverUsageError(error instanceof Error ? error.message : String(error));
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
  error?: { code: string; message: string; hint: string };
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

/** The flag combinations that cannot be acted on, as a message. */
function flagProblem(args: RecoverArgs, platformRoot?: string): string | undefined {
  if (args.passwordStdin && args.generate) {
    return "Use either --password-stdin or --generate, not both.";
  }
  if ((args.ownerCode || args.selectOwner !== undefined) && (args.passwordStdin || args.generate)) {
    return "--owner-code / --select-owner cannot be combined with --password-stdin or --generate.";
  }
  if (args.yes && !args.passwordStdin && !args.generate && !isOwnerCodeMode(args, platformRoot)) {
    return "A password source is required to apply: pass --password-stdin or --generate.";
  }
  return undefined;
}

interface AdminIdentity {
  email: string;
  tenantId: string;
}

/** Email and tenant, or the reason they cannot be determined. */
function resolveIdentity(args: RecoverArgs, context: RecoverContext): AdminIdentity | string {
  const auth = context.gateway.auth;
  const email = canonicalizeEmail(
    args.email ?? context.env.GATEWAY_BOOTSTRAP_ADMIN_EMAIL ?? auth?.bootstrap?.adminEmail ?? "",
  );
  if (!email) {
    return "Admin email is unknown: pass --email, or set GATEWAY_BOOTSTRAP_ADMIN_EMAIL / gateway.auth.bootstrap.adminEmail.";
  }
  // The gateway's own order (config, then env, then default): a recovery that
  // used another order would repair an admin in a tenant nobody logs into.
  const tenantId =
    args.tenant ?? auth?.bootstrap?.tenantId ?? context.env.GATEWAY_BOOTSTRAP_TENANT_ID ?? DEFAULT_TENANT;
  return { email, tenantId };
}

interface Stores {
  users: UsersStore;
  credentials: CredentialsStore;
  memberships: MembershipsStore;
  sessions: SessionsStore;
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
  const fail = (message: string, hint: string): number => {
    if (args.json) {
      out.json({
        ok: false,
        error: { code: "KB_INSTALL_RECOVERY_FAILED", message, hint },
      });
    } else {
      out.error(`KB_INSTALL_RECOVERY_FAILED: ${message}\nNext: ${hint}`);
    }
    return 1;
  };

  const effectivePlatformRoot = args.platformRoot ?? context.platformRoot;
  const problem = flagProblem(args, effectivePlatformRoot);
  if (problem) {
    return fail(problem, 'Run "kb-create doctor --platform-root <platform-root> --recover --email <email> --tenant <tenant> --password-stdin --yes" with one password source.');
  }

  if (isOwnerCodeMode(args, effectivePlatformRoot)) {
    if (!effectivePlatformRoot) {
      return fail(
        "Platform root directory is required for break-glass Owner recovery.",
        'Pass --platform-root <dir> to "kb-recover".',
      );
    }
    const docs = context.documentDatabase;
    if (!docs) {
      return fail(
        "No persistent documentDatabase is configured for this project, so there is no admin account on disk to recover. " +
          "Check `platform.adapters.documentDatabase` in the platform config.",
        'Run "kb-create doctor --platform-root <platform-root>" to inspect the platform config.',
      );
    }
    const host = gateway.host ?? DEFAULT_GATEWAY_HOST;
    const port = gateway.port ?? DEFAULT_GATEWAY_PORT;
    if (await context.isPortListening(host, port)) {
      return fail(
        `Something is listening on ${host}:${port}, so the host may be running and writing to the database. ` +
          'Run "kb-create stop" first.',
        'Run "kb-create stop --platform-root <platform-root>", then retry recovery.',
      );
    }
    const tenantId =
      args.tenant ??
      gateway.auth?.bootstrap?.tenantId ??
      context.env.GATEWAY_BOOTSTRAP_TENANT_ID ??
      DEFAULT_TENANT;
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

      // INV-08: NEVER print raw secret bytes to stdout, JSON, or logs!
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
            "  Exchange the code via Studio /recover or POST /api/auth/recover after starting the host.\n",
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
  const identity = resolveIdentity(args, context);
  if (typeof identity === "string") {
    return fail(identity, 'Pass --email to "kb-create doctor --platform-root <platform-root> --recover" and retry.');
  }
  const docs = context.documentDatabase;
  if (!docs) {
    return fail(
      "No persistent documentDatabase is configured for this project, so there is no admin account on disk to recover. " +
        "Check `platform.adapters.documentDatabase` in the platform config.",
      'Run "kb-create doctor --platform-root <platform-root>" to inspect the platform config.',
    );
  }
  const host = gateway.host ?? DEFAULT_GATEWAY_HOST;
  const port = gateway.port ?? DEFAULT_GATEWAY_PORT;
  if (await context.isPortListening(host, port)) {
    return fail(
      `Something is listening on ${host}:${port}, so the host may be running and writing to the database. ` +
        'Run "kb-create stop" first.',
      'Run "kb-create stop --platform-root <platform-root>", then retry recovery.',
    );
  }

  const stores: Stores = {
    users: new UsersStore(docs),
    credentials: new CredentialsStore(docs),
    memberships: new MembershipsStore(docs),
    sessions: new SessionsStore(docs, { refreshTtlMs: 0, graceWindowMs: 0 }),
  };
  const existing = await stores.users.findByEmailTenant(identity.email, identity.tenantId);
  if (!args.yes) {
    reportDryRun(args, out, identity, existing, await planRepairs(existing, identity.tenantId, stores.memberships));
    return 0;
  }

  const generated = args.generate ? randomBytes(18).toString("base64url") : undefined;
  const password = generated ?? (await context.readStdin());
  if (!password) {
    return fail("Empty password on stdin.", 'Pipe a non-empty password to "kb-create doctor --platform-root <platform-root> --recover --password-stdin --yes".');
  }
  try {
    reportApplied(args, out, await applyRecovery(context, stores, identity, password), generated);
    return 0;
  } catch (error) {
    if (error instanceof ResetAdminError) {
      return fail(error.message, 'Pass a password that meets the configured policy to "kb-create doctor --platform-root <platform-root> --recover --password-stdin --yes".');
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
